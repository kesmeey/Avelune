import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const GRADING_VALID = new Set(["graded", "empty_patch", "patch_apply_failed"]);
const GRADING_INFRA = new Set(["infrastructure_error", "invalid_test_run", "grader_launch_error", "grader_process_error", "invalid_fixture_preflight"]);
const numeric = value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const money = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
const counts = (rows, key) => Object.fromEntries([...new Set(rows.map(row => row[key] ?? "unknown"))].map(value => [value, rows.filter(row => (row[key] ?? "unknown") === value).length]));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

/** Never convert an absent response/usage/pricing field to a complete zero total. */
export function providerUsage(requests, pricing) {
  const rows = requests.map(row => {
    const usage = row.usage ?? {};
    const cache = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens;
    return {
      status: row.status,
      returnedModel: row.returnedModel ?? "unknown",
      input: numeric(usage.prompt_tokens) ? usage.prompt_tokens : null,
      cache: numeric(cache) ? cache : null,
      output: numeric(usage.completion_tokens) ? usage.completion_tokens : null,
    };
  });
  // A transport may abort after its final numeric usage receipt. Preserve the
  // transport status, but do not discard known billed usage or relabel success.
  const settled = row => ![undefined, "reserved", "unsettled"].includes(row.status);
  const complete = field => rows.every(row => settled(row) && row[field] !== null);
  const known = field => rows.reduce((total, row) => total + (row[field] ?? 0), 0);
  const cacheConsistent = rows.every(row => row.input === null || row.cache === null || row.cache <= row.input);
  const inputComplete = complete("input"), outputComplete = complete("output"), cacheComplete = complete("cache") && cacheConsistent;
  const pricingKnown = pricing && money(pricing.input) && money(pricing.output) && money(pricing.cacheRead ?? pricing.input);
  const inputTokens = inputComplete ? known("input") : null;
  const outputTokens = outputComplete ? known("output") : null;
  const cachedInputTokens = cacheComplete ? known("cache") : null;
  const estimatedUsd = pricingKnown && inputComplete && outputComplete && cacheComplete
    ? ((inputTokens - cachedInputTokens) * pricing.input + cachedInputTokens * (pricing.cacheRead ?? pricing.input) + outputTokens * pricing.output) / 1e6 : null;
  return {
    reservations: rows.length,
    byStatus: counts(rows, "status"),
    returnedModels: counts(rows, "returnedModel"),
    completed: rows.filter(row => row.status === "completed").length,
    inputComplete, outputComplete, cacheComplete, cacheConsistent,
    inputTokens, outputTokens, cachedInputTokens, estimatedUsd,
    missingOrUnsettledInputRequests: rows.filter(row => !settled(row) || row.input === null).length,
    missingOrUnsettledOutputRequests: rows.filter(row => !settled(row) || row.output === null).length,
    missingOrUnsettledCacheRequests: rows.filter(row => !settled(row) || row.cache === null).length,
    knownReceiptLowerBound: { inputTokens: known("input"), cachedInputTokens: known("cache"), outputTokens: known("output") },
    pricingSource: "Application model configuration; estimate, not provider invoice",
  };
}

/** Wire roles come from proxy headers, not inferred application attempt counts. */
export function wireRoleAccounting(requests, pricing) {
  return Object.fromEntries([...new Set(requests.map(row => row.role ?? "unknown"))].map(role => {
    const selected = requests.filter(row => (row.role ?? "unknown") === role);
    const sizes = selected.map(row => row.schemaBytes).filter(numeric);
    return [role, { ...providerUsage(selected, pricing), distinctApplicationRequestIds: new Set(selected.map(row => row.appModelRequestId).filter(Boolean)).size, requestsWithApplicationRequestId: selected.filter(row => row.appModelRequestId).length, schemaBytes: { knownRequests: sizes.length, total: sizes.reduce((n, value) => n + value, 0), minimum: sizes.length ? Math.min(...sizes) : null, maximum: sizes.length ? Math.max(...sizes) : null }, schemaByteLengthHistogram: counts(selected.map(row => ({ bytes: numeric(row.schemaBytes) ? row.schemaBytes : "unknown" })), "bytes"), offeredToolSetHistogram: counts(selected.map(row => ({ signature: Array.isArray(row.toolNames) ? JSON.stringify([...row.toolNames].sort()) : "unknown" })), "signature"), offeredSchemaMetadataHistogram: counts(selected.map(row => ({ signature: Array.isArray(row.toolNames) && numeric(row.schemaBytes) ? JSON.stringify({ toolNames: [...row.toolNames].sort(), schemaBytes: row.schemaBytes }) : "unknown" })), "signature") }];
  }));
}

/** Wire metadata is weaker evidence than an exact serialized-schema hash. */
export function schemaMetadataEvidence(fullRoles, prunedRoles) {
  const sameVariants = (full, pruned) => {
    if (!full || !pruned || full.unknown || pruned.unknown) return null;
    return JSON.stringify(Object.keys(full).sort()) === JSON.stringify(Object.keys(pruned).sort());
  };
  return Object.fromEntries([...new Set([...Object.keys(fullRoles), ...Object.keys(prunedRoles)])].map(role => {
    const full = fullRoles[role], pruned = prunedRoles[role];
    return [role, { sameToolNameSetVariants: sameVariants(full?.offeredToolSetHistogram, pruned?.offeredToolSetHistogram), sameSerializedByteLengthVariants: sameVariants(full?.schemaByteLengthHistogram, pruned?.schemaByteLengthHistogram), sameToolNameAndByteLengthVariants: sameVariants(full?.offeredSchemaMetadataHistogram, pruned?.offeredSchemaMetadataHistogram), exactWireSchemaJsonEquality: null, evidence: "Only offered names and serialized byte length were stored at the live forwarding boundary; matching metadata is consistent with equal frozen deterministic definitions, but exact wire schema hashes were not recorded" }];
  }));
}

export function selectionAccounting(selections) {
  const byRole = {};
  for (const role of [...new Set(selections.map(row => row.role ?? "unknown"))]) {
    const rows = selections.filter(row => (row.role ?? "unknown") === role);
    const known = rows.filter(row => numeric(row.beforeCount) && numeric(row.authorizedCount) && numeric(row.afterCount));
    const narrowed = known.filter(row => row.afterCount < row.authorizedCount).length;
    byRole[role] = { selections: rows.length, knownCountSelections: known.length, narrowed, narrowingFraction: known.length ? narrowed / known.length : null, fallback: rows.filter(row => row.mode === "fallback").length, authorizedDefinitionSum: known.reduce((n, row) => n + row.authorizedCount, 0), offeredDefinitionSum: known.reduce((n, row) => n + row.afterCount, 0), beforeAfterHistogram: counts(known.map(row => ({ change: row.beforeCount + "->" + row.afterCount })), "change"), byMode: counts(rows, "mode"), byReason: counts(rows, "reason") };
  }
  return byRole;
}

/** The extra 600 requests authorize the whole experiment, not each run ID. */
export function crossRunAccounting({ plan, ledger, pricing, priorRuns = [], finish = null, operatorStop = null }) {
  const issues = [], expected = plan.crossRunBudget?.priorRuns ?? plan.protocolRevision?.priorRuns ?? [];
  const cap = plan.crossRunBudget?.authorizedNewTotal ?? plan.newAuthorizedRequestCap;
  if (!numeric(cap) || cap === 0) issues.push("Missing/invalid authorized request cap");
  const seen = new Set();
  for (const prior of priorRuns) {
    if (seen.has(prior.runId) || prior.runId === plan.runId) issues.push("Duplicate/cyclic prior run " + prior.runId);
    seen.add(prior.runId);
    const declaration = expected.find(row => row.runId === prior.runId);
    if (!declaration) issues.push("Undeclared prior run " + prior.runId);
    else {
      if (declaration.ledgerSha256 && declaration.ledgerSha256 !== prior.ledgerSha256) issues.push("Prior ledger hash differs: " + prior.runId);
      if (declaration.reservedRequests !== prior.ledger.reservationEvents) issues.push("Prior reservation count differs: " + prior.runId);
    }
    issues.push(...prior.ledger.issues.map(text => prior.runId + ": " + text));
    if (prior.ledger.incompleteTrailingLine) issues.push("Prior ledger has incomplete tail: " + prior.runId);
    if (prior.ledger.requests.some(row => row.status === "unsettled")) issues.push("Prior run has unsettled requests: " + prior.runId);
  }
  for (const declaration of expected) if (!seen.has(declaration.runId)) issues.push("Missing prior run ledger: " + declaration.runId);
  const priorReserved = priorRuns.reduce((n, row) => n + row.ledger.reservationEvents, 0), reserved = priorReserved + ledger.reservationEvents;
  if (plan.crossRunBudget) {
    if (priorReserved !== plan.crossRunBudget.priorReservedRequests) issues.push("Declared prior budget differs from ledgers");
    if (cap - priorReserved !== plan.crossRunBudget.remainingThisRun) issues.push("Declared remaining budget differs from ledgers");
  }
  if (reserved > cap) issues.push("Cross-run provider reservation count exceeded authorized cap");
  const runs = [...priorRuns, { runId: plan.runId, ledger, pricing, finish, operatorStop }];
  const usage = providerUsage(runs.flatMap(row => row.ledger.requests), pricing);
  const runUsage = runs.map(row => ({ runId: row.runId, state: row.operatorStop ? "operator_stopped" : row.finish ? "finished" : "running_or_unfinalized", provider: providerUsage(row.ledger.requests, row.pricing), wireRoles: wireRoleAccounting(row.ledger.requests, row.pricing), requestsByPhase: counts(row.ledger.requests, "phase") }));
  usage.estimatedUsd = runUsage.every(row => row.provider.estimatedUsd !== null) ? runUsage.reduce((n, row) => n + row.provider.estimatedUsd, 0) : null;
  if (expected.some(row => !seen.has(row.runId))) {
    usage.inputComplete = false; usage.outputComplete = false; usage.cacheComplete = false;
    usage.inputTokens = null; usage.outputTokens = null; usage.cachedInputTokens = null; usage.estimatedUsd = null;
  }
  return {
    issues,
    budget: { authorizedNewLimit: cap, priorReservedRequests: priorReserved, reservedThisRun: ledger.reservationEvents, reserved, settledThisRun: ledger.settledEvents, settled: runs.reduce((n, row) => n + row.ledger.settledEvents, 0), remaining: cap - reserved, partialLedgerTail: ledger.incompleteTrailingLine, unresolvedReservations: runs.reduce((n, row) => n + row.ledger.requests.filter(item => item.status === "unsettled").length, 0) },
    provider: usage, runs: runUsage,
  };
}

export function readLedger(text) {
  const lines = text.split(/\r?\n/), reservations = new Map(), receipts = new Map(), issues = [];
  let incompleteTrailingLine = false, reservationEvents = 0, settledEvents = 0;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch {
      if (index === lines.length - 1) incompleteTrailingLine = true;
      else issues.push("Malformed ledger line " + (index + 1));
      continue;
    }
    if (!["reserved", "settled"].includes(row.type) || !Number.isInteger(row.sequence) || row.sequence < 1) {
      issues.push("Invalid ledger event at line " + (index + 1)); continue;
    }
    const collection = row.type === "reserved" ? reservations : receipts;
    if (row.type === "reserved") reservationEvents++; else settledEvents++;
    if (collection.has(row.sequence)) issues.push("Duplicate " + row.type + " event for sequence " + row.sequence);
    else collection.set(row.sequence, row);
  }
  for (const sequence of receipts.keys()) if (!reservations.has(sequence)) issues.push("Receipt without reservation " + sequence);
  const requests = [...reservations].sort(([a], [b]) => a - b).map(([sequence, reservation]) => {
    const receipt = receipts.get(sequence);
    if (receipt && ["caseKey", "instanceId", "arm", "phase", "role", "appModelRequestId", "appRunId"].some(key => receipt[key] !== reservation[key])) issues.push("Receipt identity differs at sequence " + sequence);
    return { ...reservation, ...(receipt ?? { status: "unsettled" }), sequence };
  });
  for (const [index, row] of requests.entries()) if (row.sequence !== index + 1) issues.push("Non-contiguous reservation sequence " + row.sequence);
  return { requests, reservationEvents, settledEvents, uniqueReservations: reservations.size, uniqueReceipts: receipts.size, incompleteTrailingLine, issues };
}

function roleAccounting(metrics) {
  const rows = metrics?.modelRequests ?? [];
  const roles = {};
  for (const role of [...new Set(rows.map(row => row.role ?? "unknown"))]) {
    const selected = rows.filter(row => (row.role ?? "unknown") === role);
    const complete = selected.every(row => numeric(row.usage?.input) && numeric(row.usage?.output));
    roles[role] = {
      applicationHttpAttempts: selected.length,
      byStatus: counts(selected, "status"),
      usageComplete: complete,
      missingUsageAttempts: selected.filter(row => !numeric(row.usage?.input) || !numeric(row.usage?.output)).length,
      knownReceiptInputTokens: selected.reduce((n, row) => n + (numeric(row.usage?.input) ? row.usage.input : 0), 0),
      knownReceiptOutputTokens: selected.reduce((n, row) => n + (numeric(row.usage?.output) ? row.usage.output : 0), 0),
    };
  }
  return roles;
}

/** Input-only comparison does not require known cache pricing. */
export function comparePairs(pairs) {
  const inputComplete = pairs.length > 0 && pairs.every(pair => pair.full.inputComplete && pair.pruned.inputComplete);
  const costComplete = pairs.length > 0 && pairs.every(pair => pair.full.estimatedUsd !== null && pair.pruned.estimatedUsd !== null);
  const fullInput = inputComplete ? pairs.reduce((n, pair) => n + pair.full.inputTokens, 0) : null;
  const prunedInput = inputComplete ? pairs.reduce((n, pair) => n + pair.pruned.inputTokens, 0) : null;
  const fullCost = costComplete ? pairs.reduce((n, pair) => n + pair.full.estimatedUsd, 0) : null;
  const prunedCost = costComplete ? pairs.reduce((n, pair) => n + pair.pruned.estimatedUsd, 0) : null;
  return {
    pairs: pairs.length,
    aggregation: "Input/cost reduction = 1 - sum(pruned) / sum(full), not the mean of per-task percentages",
    inputComplete,
    fullInputTokens: fullInput,
    prunedInputTokens: prunedInput,
    inputReduction: pairs.length && fullInput > 0 ? 1 - prunedInput / fullInput : null,
    fullRequests: pairs.length ? pairs.reduce((n, pair) => n + pair.full.reservations, 0) : null,
    prunedRequests: pairs.length ? pairs.reduce((n, pair) => n + pair.pruned.reservations, 0) : null,
    fullCachedInputTokens: pairs.length && pairs.every(pair => pair.full.cacheComplete) ? pairs.reduce((n, pair) => n + pair.full.cachedInputTokens, 0) : null,
    prunedCachedInputTokens: pairs.length && pairs.every(pair => pair.pruned.cacheComplete) ? pairs.reduce((n, pair) => n + pair.pruned.cachedInputTokens, 0) : null,
    fullOutputTokens: pairs.length && pairs.every(pair => pair.full.outputComplete) ? pairs.reduce((n, pair) => n + pair.full.outputTokens, 0) : null,
    prunedOutputTokens: pairs.length && pairs.every(pair => pair.pruned.outputComplete) ? pairs.reduce((n, pair) => n + pair.pruned.outputTokens, 0) : null,
    fullEstimatedUsd: fullCost,
    prunedEstimatedUsd: prunedCost,
    estimatedCostReduction: pairs.length && fullCost > 0 ? 1 - prunedCost / fullCost : null,
    perPair: pairs.map(pair => ({ instanceId: pair.instanceId, fullInputTokens: pair.full.inputTokens, prunedInputTokens: pair.pruned.inputTokens, inputReduction: pair.full.inputComplete && pair.pruned.inputComplete && pair.full.inputTokens > 0 ? 1 - pair.pruned.inputTokens / pair.full.inputTokens : null })),
  };
}

function mergeRoles(cases) {
  const result = {};
  for (const item of cases) for (const [role, row] of Object.entries(item.roles)) {
    const prior = result[role] ?? { applicationHttpAttempts: 0, missingUsageAttempts: 0, knownReceiptInputTokens: 0, knownReceiptOutputTokens: 0 };
    for (const key of Object.keys(prior)) prior[key] += row[key];
    result[role] = prior;
  }
  return result;
}

export function analyseData({ plan, outcomes, ledger, finish = null, operatorStop = null, pricing = null, priorRuns = [], fixturePreflight = null, evidenceIssues = [] }) {
  const crossRun = crossRunAccounting({ plan, ledger, pricing, priorRuns, finish, operatorStop });
  const issues = [...ledger.issues, ...crossRun.issues, ...evidenceIssues];
  const selected = plan.cases ?? [];
  const selectedFormal = selected.filter(task => task.purpose === "formal");
  const selectedIds = new Set(selected.map(task => task.instance_id));
  if ((finish || operatorStop) && (ledger.incompleteTrailingLine || ledger.requests.some(row => row.status === "unsettled"))) issues.push("Ended run still has incomplete provider ledger evidence");
  const outcomeMap = new Map();
  for (const outcome of outcomes) {
    if (outcomeMap.has(outcome.instanceId)) issues.push("Duplicate task outcome " + outcome.instanceId);
    if (!selectedIds.has(outcome.instanceId)) issues.push("Outcome for unselected task " + outcome.instanceId);
    outcomeMap.set(outcome.instanceId, outcome);
  }
  for (const row of ledger.requests) {
    const task = selected.find(task => task.instance_id === row.instanceId);
    if (!task) issues.push("Reservation for unselected task " + row.instanceId);
    else if (task.purpose !== row.phase) issues.push("Reservation phase differs for " + row.instanceId);
  }
  const cases = selected.flatMap(task => ["pruned", "full"].map(arm => {
    const outcome = outcomeMap.get(task.instance_id)?.arms?.[arm];
    const requests = ledger.requests.filter(row => row.instanceId === task.instance_id && row.arm === arm);
    if (requests.length > task.requestLimit) issues.push("Per-case reservation budget exceeded: " + task.instance_id + "/" + arm);
    if (outcome?.provider && outcome.provider.requests !== requests.length) issues.push("Outcome/ledger request count differs: " + task.instance_id + "/" + arm);
    const usage = providerUsage(requests, pricing), metrics = outcome?.applicationMetrics;
    for (const selection of metrics?.selections ?? []) {
      if (!numeric(selection.afterCount) || !numeric(selection.authorizedCount) || selection.afterCount > selection.authorizedCount) issues.push("Tool offering expanded authorization at " + task.instance_id + "/" + arm);
      if (arm === "full" && selection.afterCount !== selection.authorizedCount) issues.push("Full arm unexpectedly narrowed tools at " + task.instance_id);
      if (selection.role && selection.role !== "assistant" && selection.afterCount !== selection.authorizedCount) issues.push("Specialist tools unexpectedly narrowed at " + task.instance_id + "/" + selection.role);
    }
    const roles = roleAccounting(metrics);
    const fixture = outcome?.preflight ?? outcomeMap.get(task.instance_id)?.preflight ?? fixturePreflight?.results?.find(row => row.instance_id === task.instance_id);
    const invalidFixture = fixture?.fixtureValid === false;
    const validGrade = !!outcome && !invalidFixture && GRADING_VALID.has(outcome.evaluationStatus);
    const infrastructure = !!outcome && (invalidFixture || outcome.status === "infrastructure_error" || GRADING_INFRA.has(outcome.evaluationStatus));
    const applicationInput = Object.values(roles).reduce((n, row) => n + row.knownReceiptInputTokens, 0);
    const selections = metrics?.selections ?? [], selectionByRequest = new Map(selections.filter(row => row.modelRequestId).map(row => [row.modelRequestId, row]));
    const linkedWire = requests.map(row => ({ ...row, selection: selectionByRequest.get(row.appModelRequestId) }));
    const narrowedWire = linkedWire.filter(row => row.selection && row.selection.afterCount < row.selection.authorizedCount);
    const wireSelectionCoverageComplete = linkedWire.every(row => row.selection || (row.role === "maintenance" && Array.isArray(row.toolNames) && row.toolNames.length === 0));
    return {
      instanceId: task.instance_id, repo: task.repo, phase: task.purpose, arm,
      status: outcome?.status ?? (requests.length ? "in_progress" : "not_started"),
      observedOutcome: !!outcome, evaluationStatus: invalidFixture ? "invalid_fixture_preflight" : outcome?.evaluationStatus ?? "not_graded", recordedEvaluationStatus: outcome?.evaluationStatus ?? "not_graded", fixturePreflightValid: fixture?.fixtureValid ?? null,
      officialGradeValid: validGrade, infrastructureError: infrastructure,
      resolved: validGrade ? outcome.resolved === true : null,
      appSelfReportedPassed: outcome?.appSelfReportedPassed ?? null,
      provider: usage, wireRoles: wireRoleAccounting(requests, pricing), roles,
      accountingReconciliation: { applicationHttpAttempts: metrics?.modelRequests?.length ?? null, providerReservations: requests.length, applicationKnownInputTokens: metrics ? applicationInput : null, wireKnownInputTokens: usage.knownReceiptLowerBound.inputTokens, inputReceiptTotalsEqual: metrics ? applicationInput === usage.knownReceiptLowerBound.inputTokens : null },
      selections: selections.map(row => ({ role: row.role, mode: row.mode, reason: row.reason, beforeCount: row.beforeCount, authorizedCount: row.authorizedCount, afterCount: row.afterCount })),
      selectionByRole: selectionAccounting(selections),
      pruningExposure: { selectionEvents: selections.length, narrowedSelectionEvents: selections.filter(row => row.afterCount < row.authorizedCount).length, providerReservations: requests.length, providerRequestsLinkedToSelection: linkedWire.filter(row => row.selection).length, providerRequestsWithNarrowedTools: narrowedWire.length, wireSelectionCoverageComplete, fractionOfAllProviderRequestsNarrowed: requests.length && wireSelectionCoverageComplete ? narrowedWire.length / requests.length : null, providerRoleMetadataMissing: requests.filter(row => !row.role).length },
      tools: { observedSdkCalls: metrics?.toolInvocations?.length ?? null, serviceAttempts: metrics?.toolAttempts?.length ?? null, enteredActions: metrics?.toolAttempts?.filter(row => row.executed).length ?? null },
      elapsedMs: outcome?.elapsedMs ?? null, cleanupConfirmed: outcome?.cleanup?.confirmed ?? null,
    };
  }));
  const formal = cases.filter(item => item.phase === "formal");
  const pairs = selectedFormal.map(task => ({ instanceId: task.instance_id, full: formal.find(row => row.instanceId === task.instance_id && row.arm === "full"), pruned: formal.find(row => row.instanceId === task.instance_id && row.arm === "pruned") }));
  const observed = pairs.filter(pair => pair.full.observedOutcome && pair.pruned.observedOutcome);
  const graded = observed.filter(pair => pair.full.officialGradeValid && pair.pruned.officialGradeValid && !pair.full.infrastructureError && !pair.pruned.infrastructureError);
  const inputComparable = graded.filter(pair => pair.full.provider.reservations > 0 && pair.pruned.provider.reservations > 0 && pair.full.provider.inputComplete && pair.pruned.provider.inputComplete);
  const jointlySolved = inputComparable.filter(pair => pair.full.resolved && pair.pruned.resolved);
  const asInputPair = pair => ({ instanceId: pair.instanceId, full: pair.full.provider, pruned: pair.pruned.provider });
  const groups = Object.fromEntries(["development", "formal"].map(phase => [phase, Object.fromEntries(["pruned", "full"].map(arm => {
    const rows = cases.filter(item => item.phase === phase && item.arm === arm);
    const records = ledger.requests.filter(row => row.phase === phase && row.arm === arm);
    const valid = rows.filter(row => row.officialGradeValid && !row.infrastructureError), solved = valid.filter(row => row.resolved);
    const appPassed = valid.filter(row => row.appSelfReportedPassed);
    return [arm, {
      selectedTasks: rows.length, outcomeRows: rows.filter(row => row.observedOutcome).length,
      officialValidGrades: valid.length, resolved: solved.length,
      resolvedRateAmongValidGrades: valid.length ? solved.length / valid.length : null,
      resolvedRateOfAssignedTasks: finish && rows.every(row => row.observedOutcome) && valid.length === rows.length ? solved.length / rows.length : null,
      infrastructureErrors: rows.filter(row => row.infrastructureError).length,
      ungradedOrPending: rows.filter(row => !row.officialGradeValid).length,
      appSelfReportedPassedWithValidGrade: appPassed.length,
      reviewerFalsePasses: appPassed.filter(row => !row.resolved).length,
      reviewerFalsePassRate: appPassed.length ? appPassed.filter(row => !row.resolved).length / appPassed.length : null,
      provider: providerUsage(records, pricing),
      wireRoleAccounting: wireRoleAccounting(records, pricing),
      roleAccounting: mergeRoles(rows),
      selectionByRole: selectionAccounting(rows.flatMap(row => row.selections)),
      pruningExposure: { taskArmsWithSelectionEvidence: rows.filter(row => row.pruningExposure.selectionEvents > 0).length, taskArmsWithObservedSelectionNarrowing: rows.filter(row => row.pruningExposure.narrowedSelectionEvents > 0).length, taskArmsWithWireNarrowing: rows.filter(row => row.pruningExposure.providerRequestsWithNarrowedTools > 0).length, providerRequestsWithNarrowedTools: rows.reduce((n, row) => n + row.pruningExposure.providerRequestsWithNarrowedTools, 0), providerRequestsLinkedToSelection: rows.reduce((n, row) => n + row.pruningExposure.providerRequestsLinkedToSelection, 0), fractionOfAllProviderRequestsNarrowed: records.length && rows.every(row => row.pruningExposure.wireSelectionCoverageComplete) ? rows.reduce((n, row) => n + row.pruningExposure.providerRequestsWithNarrowedTools, 0) / records.length : null, providerRoleMetadataMissing: rows.reduce((n, row) => n + row.pruningExposure.providerRoleMetadataMissing, 0) },
    }];
  }))]));
  const pruningExposedPairs = inputComparable.filter(pair => pair.pruned.pruningExposure.providerRequestsWithNarrowedTools > 0);
  const exposureByPair = pairs.map(pair => {
    const knownSelections = pair.pruned.selections.length > 0, narrowed = pair.pruned.pruningExposure.narrowedSelectionEvents;
    return { instanceId: pair.instanceId, observedBothArms: pair.full.observedOutcome && pair.pruned.observedOutcome, normalArmSelectionByRole: pair.pruned.selectionByRole, normalArmPruningExposure: pair.pruned.pruningExposure, sameObservedToolSetsByRole: Object.fromEntries([...new Set([...Object.keys(pair.full.wireRoles), ...Object.keys(pair.pruned.wireRoles)])].map(role => {
      const full = pair.full.wireRoles[role], pruned = pair.pruned.wireRoles[role];
      return [role, full && pruned ? JSON.stringify(Object.keys(full.offeredToolSetHistogram).sort()) === JSON.stringify(Object.keys(pruned.offeredToolSetHistogram).sort()) : null];
    })), observedSchemaEvidenceByRole: schemaMetadataEvidence(pair.full.wireRoles, pair.pruned.wireRoles), causalInterpretation: !knownSelections ? "insufficient_selection_evidence" : narrowed === 0 ? "No observed task-tool narrowing; token/quality differences cannot be attributed to pruning" : pair.pruned.pruningExposure.providerRequestsWithNarrowedTools === 0 ? "Narrowing appears in selection telemetry only; forwarded provider exposure is unproven" : "Task narrowing was exposed; one paired execution cannot isolate schema-only effects from changed trajectories" };
  });
  return {
    runId: plan.runId, final: !!(finish || operatorStop),
    state: operatorStop ? "operator_stopped" : finish ? (cases.every(row => row.observedOutcome) ? "finished_all_selected" : "finished_partial") : "running",
    runEnd: operatorStop ? { kind: "operator_stop", reason: operatorStop.reason, formalInferenceStarted: operatorStop.formalInferenceStarted } : finish ? { kind: "coordinator_finish", completedPairs: finish.completedPairs, selectedPairs: finish.selectedPairs } : null,
    protocol: { revision: plan.version, revisionReason: plan.protocolRevision?.reason ?? null, formalSelection: plan.protocolRevision?.formalSelection ?? "Original frozen selection", perCaseTotalModelRequests: plan.settings?.perCaseTotalModelRequests ?? null, perRoleMaxModelCalls: plan.settings?.perRoleMaxModelCalls ?? null, perCaseWallMs: plan.settings?.perCaseWallMs ?? null, previousSeparateAuthorizationRequestsUsed: plan.previousAuthorizedRequestsUsed ?? null },
    auditIssues: [...new Set(issues)], auditPassed: issues.length === 0,
    providerBudget: crossRun.budget,
    allPhasesProviderSpend: providerUsage(ledger.requests, pricing),
    allAuthorizedExperimentProviderSpend: crossRun.provider,
    experimentRuns: crossRun.runs,
    formalSelectedPairs: selectedFormal.length, formalObservedPairs: observed.length, formalOfficiallyGradedPairs: graded.length,
    formalPairedQuality: { validPairedTasks: graded.length, jointlySolved: graded.filter(pair => pair.full.resolved && pair.pruned.resolved).length, onlyFullSolved: graded.filter(pair => pair.full.resolved && !pair.pruned.resolved).length, onlyPrunedSolved: graded.filter(pair => !pair.full.resolved && pair.pruned.resolved).length, neitherSolved: graded.filter(pair => !pair.full.resolved && !pair.pruned.resolved).length },
    inputComparablePairedTasks: comparePairs(inputComparable.map(asInputPair)),
    jointlySolvedPairedTasks: comparePairs(jointlySolved.map(asInputPair)),
    pruningExposedPairedTasks: comparePairs(pruningExposedPairs.map(asInputPair)),
    jointlySolvedPruningExposedPairedTasks: comparePairs(pruningExposedPairs.filter(pair => pair.full.resolved && pair.pruned.resolved).map(asInputPair)),
    pruningExposureByFormalPair: exposureByPair,
    groups, cases,
    limitations: ["This fixed requests/pytest/sphinx subset is not the SWE-bench Lite leaderboard.", "Usage/cost totals are null when incomplete; known receipt totals are lower bounds, not replacement complete totals.", "A failed transport status can coexist with a complete numeric provider usage receipt; usage completeness does not relabel transport success.", "The provider ledger includes every role; application per-role HTTP attempts can additionally include calls rejected locally before provider forwarding.", "Input reduction across all solved/unsolved tasks can reflect behavior changes; jointly solved paired results are shown separately.", "Cases with no observed normal-arm task narrowing cannot support a causal pruning-savings claim; worker/reviewer role bypass and fallback must be included.", "There is one execution per arm and a small fixed sample, with no repeated trials; fresh run IDs, histories and provider nondeterminism can produce different trajectories even at temperature zero.", "Development and operator-stopped runs count toward spending and request authorization, and remain excluded from formal paired efficacy results.", "The English benchmark task/delegation protocol avoids a pre-existing Chinese scoped-prohibition classification issue; it does not demonstrate that the production Chinese TaskGraph issue is fixed.", "Configuration prices are estimates. Cache differences can make monetary changes differ from input-token changes."],
  };
}

export function analyseRun(runRoot) {
  const directory = path.resolve(runRoot), read = name => JSON.parse(fs.readFileSync(path.join(directory, name), "utf8"));
  const plan = read("plan.json"), outcomes = fs.existsSync(path.join(directory, "outcomes.json")) ? read("outcomes.json") : [];
  const ledger = readLedger(fs.readFileSync(path.join(directory, "meter/requests.jsonl"), "utf8"));
  const finish = fs.existsSync(path.join(directory, "finish.json")) ? read("finish.json") : null;
  const operatorStop = fs.existsSync(path.join(directory, "operator-stop.json")) ? read("operator-stop.json") : null;
  const { planHash, ...body } = plan;
  const evidenceIssues = planHash && hash(JSON.stringify(body)) !== planHash ? ["Frozen plan hash differs"] : [];
  let pricing = null;
  for (const outcome of outcomes) for (const arm of Object.values(outcome.arms ?? {})) {
    if (!arm.caseRoot) continue;
    const relative = path.relative(directory, path.resolve(arm.caseRoot));
    if (relative.startsWith("..") || path.isAbsolute(relative)) { evidenceIssues.push("Case evidence path escapes run directory"); continue; }
    const configPath = path.join(arm.caseRoot, "app/config.json");
    if (fs.existsSync(configPath)) {
      const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
      const prices = config.pi?.providers?.[0]?.models?.[0]?.cost ?? null;
      if (pricing && JSON.stringify(pricing) !== JSON.stringify(prices)) evidenceIssues.push("Pricing differs between cases");
      pricing ??= prices;
    }
    const sourcePath = path.join(arm.caseRoot, "app-source-manifest.json");
    if (fs.existsSync(sourcePath)) {
      const source = JSON.parse(fs.readFileSync(sourcePath, "utf8")).sourceHashes;
      for (const [name, expected] of Object.entries(plan.source ?? {})) if (source[name] !== expected) evidenceIssues.push("Case source differs: " + outcome.instanceId + "/" + name);
    }
    const gradePath = path.join(arm.caseRoot, "official-grade.json");
    if (fs.existsSync(gradePath)) {
      const grade = JSON.parse(fs.readFileSync(gradePath, "utf8"));
      if (grade.resolved !== arm.resolved || grade.evaluationStatus !== arm.evaluationStatus) evidenceIssues.push("Recorded official grade differs: " + outcome.instanceId);
    }
  }
  const priorRuns = [];
  for (const declaration of plan.crossRunBudget?.priorRuns ?? plan.protocolRevision?.priorRuns ?? []) {
    if (!/^[a-z0-9_.-]{1,80}$/.test(declaration.runId)) { evidenceIssues.push("Invalid prior run ID"); continue; }
    const priorRoot = path.join(path.dirname(directory), declaration.runId), priorLedgerPath = path.join(priorRoot, "meter/requests.jsonl");
    if (!fs.existsSync(priorLedgerPath)) { evidenceIssues.push("Missing prior ledger " + declaration.runId); continue; }
    const ledgerBytes = fs.readFileSync(priorLedgerPath), priorLedger = readLedger(ledgerBytes.toString("utf8"));
    const priorRead = name => fs.existsSync(path.join(priorRoot, name)) ? JSON.parse(fs.readFileSync(path.join(priorRoot, name), "utf8")) : null;
    const priorPlan = priorRead("plan.json"), priorOutcomes = priorRead("outcomes.json") ?? [];
    if (priorPlan?.planHash) { const { planHash: priorHash, ...priorBody } = priorPlan; if (hash(JSON.stringify(priorBody)) !== priorHash) evidenceIssues.push("Prior plan hash differs: " + declaration.runId); }
    let priorPricing = null;
    for (const outcome of priorOutcomes) for (const arm of Object.values(outcome.arms ?? {})) {
      if (!arm.caseRoot) continue;
      const relative = path.relative(priorRoot, path.resolve(arm.caseRoot));
      if (relative.startsWith("..") || path.isAbsolute(relative)) { evidenceIssues.push("Prior case evidence path escapes run directory"); continue; }
      const configPath = path.join(arm.caseRoot, "app/config.json");
      if (fs.existsSync(configPath)) {
        const costs = JSON.parse(fs.readFileSync(configPath, "utf8")).pi?.providers?.[0]?.models?.[0]?.cost ?? null;
        if (priorPricing && JSON.stringify(priorPricing) !== JSON.stringify(costs)) evidenceIssues.push("Pricing differs within prior run: " + declaration.runId);
        priorPricing ??= costs;
      }
    }
    priorRuns.push({ runId: declaration.runId, ledger: priorLedger, ledgerSha256: hash(ledgerBytes), pricing: priorPricing, finish: priorRead("finish.json"), operatorStop: priorRead("operator-stop.json") });
  }
  const projectRoot = path.resolve(directory, "../../../.."), preflightPath = path.join(projectRoot, "bench/swe/selected-preflight-v2.json");
  const fixturePreflight = fs.existsSync(preflightPath) ? JSON.parse(fs.readFileSync(preflightPath, "utf8")) : null;
  const result = analyseData({ plan, outcomes, ledger, finish, operatorStop, pricing, priorRuns, fixturePreflight, evidenceIssues });
  result.fixturePreflightEvidence = fixturePreflight ? { path: path.relative(projectRoot, preflightPath), sha256: hash(fs.readFileSync(preflightPath)), results: fixturePreflight.results.map(row => ({ instanceId: row.instance_id, purpose: row.purpose, fixtureValid: row.fixtureValid })) } : null;
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2), arg = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const runId = arg("--run-id") ?? "swe-tools-20261117-v1";
  if (!/^[a-z0-9_.-]{1,80}$/.test(runId)) throw Error("Invalid run ID");
  const root = path.resolve(import.meta.dirname, ".."), summary = analyseRun(path.join(root, "bench/swe/runs", runId));
  if (args.includes("--write")) {
    if (!summary.final && !args.includes("--partial")) throw Error("Run is not finished; use --partial to label an interim artifact");
    const output = path.join(root, "docs/benchmarks/swe-20261117", runId + (summary.final ? "-analysis.json" : "-analysis-partial.json"));
    fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(summary, null, 2) + "\n");
  }
  console.log(JSON.stringify({ state: summary.state, auditPassed: summary.auditPassed, auditIssues: summary.auditIssues, providerBudget: summary.providerBudget, allAuthorizedExperimentProviderSpend: summary.allAuthorizedExperimentProviderSpend, experimentRuns: summary.experimentRuns, formalSelectedPairs: summary.formalSelectedPairs, formalObservedPairs: summary.formalObservedPairs, inputComparablePairedTasks: summary.inputComparablePairedTasks, jointlySolvedPairedTasks: summary.jointlySolvedPairedTasks, pruningExposedPairedTasks: summary.pruningExposedPairedTasks, pruningExposureByFormalPair: summary.pruningExposureByFormalPair, groups: summary.groups }, null, 2));
}
