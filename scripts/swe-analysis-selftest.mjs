import test from "node:test";
import assert from "node:assert/strict";
import { providerUsage, readLedger, analyseData, crossRunAccounting, wireRoleAccounting, selectionAccounting, comparePairs, schemaMetadataEvidence } from "./swe-analysis.mjs";

const pricing = { input: .3, cacheRead: .006, output: 1.2 };
const request = (sequence, instanceId, arm, input = 100, output = 10) => ({ sequence, instanceId, arm, caseKey: instanceId + "-" + arm, phase: "formal", status: "completed", usage: { prompt_tokens: input, prompt_cache_hit_tokens: 50, completion_tokens: output } });
function events(rows) { return rows.flatMap(row => [{ ...row, type: "reserved", status: "reserved", usage: undefined }, { ...row, type: "settled" }]).map(row => JSON.stringify(row)).join("\n") + "\n"; }

test("missing receipts/usage/pricing never become complete zero cost or input", () => {
  const rows = [request(1, "a", "full"), { ...request(2, "a", "full"), status: "unsettled", usage: undefined }];
  const result = providerUsage(rows, pricing);
  assert.equal(result.reservations, 2); assert.equal(result.inputComplete, false); assert.equal(result.inputTokens, null); assert.equal(result.estimatedUsd, null); assert.equal(result.knownReceiptLowerBound.inputTokens, 100);
  assert.equal(providerUsage([request(1, "a", "full")], null).estimatedUsd, null);
  const noCache = request(1, "a", "full"); delete noCache.usage.prompt_cache_hit_tokens;
  const partial = providerUsage([noCache], pricing); assert.equal(partial.inputTokens, 100); assert.equal(partial.cachedInputTokens, null); assert.equal(partial.estimatedUsd, null);
});

test("ledger retains charged reservations without receipts and detects identity corruption", () => {
  const base = request(1, "a", "full"), text = JSON.stringify({ ...base, status: "reserved", type: "reserved", usage: undefined }) + "\n";
  const missing = readLedger(text); assert.equal(missing.requests[0].status, "unsettled"); assert.equal(missing.reservationEvents, 1); assert.equal(missing.settledEvents, 0);
  const corrupt = readLedger(text + JSON.stringify({ ...base, arm: "pruned", type: "settled" }) + "\n"); assert(corrupt.issues.some(text => text.includes("identity differs")));
  const duplicate = readLedger(text + text); assert.equal(duplicate.reservationEvents,2); assert.equal(duplicate.uniqueReservations,1); assert(duplicate.issues.some(text=>text.includes("Duplicate reserved")));
});

test("comparison separates graded pairs, infrastructure, jointly solved and all-phase spend", () => {
  const plan = { runId: "fixture", newAuthorizedRequestCap: 600, cases: ["a", "b", "c"].map(instance_id => ({ instance_id, repo: "fixture/repo", purpose: "formal", requestLimit: 12 })) };
  const rows = [request(1,"a","full",200),request(2,"a","pruned",100),request(3,"b","full",100),request(4,"b","pruned",50),request(5,"c","full",100),request(6,"c","pruned",100)];
  const arm = (resolved, status = "graded") => ({ status: "settled", evaluationStatus: status, resolved, provider: { requests: 1 }, appSelfReportedPassed: true, applicationMetrics: { modelRequests: [{ role: "worker", status: "completed", usage: { input: 100, output: 10 } }, { role: "maintenance", status: "completed", usage: { input: 20, output: 2 } }] } });
  const outcomes = [{ instanceId:"a",purpose:"formal",arms:{full:arm(true),pruned:arm(true)} },{instanceId:"b",purpose:"formal",arms:{full:arm(false),pruned:arm(true)} },{instanceId:"c",purpose:"formal",arms:{full:arm(false,"grader_process_error"),pruned:arm(false)} }];
  const result = analyseData({ plan, outcomes, ledger: readLedger(events(rows)), finish: {}, pricing });
  assert.equal(result.formalObservedPairs,3); assert.equal(result.formalOfficiallyGradedPairs,2); assert.equal(result.inputComparablePairedTasks.pairs,2); assert.equal(result.inputComparablePairedTasks.inputReduction,.5); assert.equal(result.jointlySolvedPairedTasks.pairs,1); assert.equal(result.jointlySolvedPairedTasks.inputReduction,.5);
  assert.equal(result.groups.formal.full.infrastructureErrors,1); assert.equal(result.groups.formal.full.resolvedRateOfAssignedTasks,null); assert.equal(result.groups.formal.pruned.resolvedRateOfAssignedTasks,2/3);
  assert.equal(result.groups.formal.full.reviewerFalsePasses,1); assert.equal(result.groups.formal.full.roleAccounting.maintenance.knownReceiptInputTokens,60); assert.equal(result.allPhasesProviderSpend.reservations,6);
});

test("known numeric usage survives a transport abort without relabeling transport success", () => {
  const aborted = { ...request(1, "a", "full", 200), status: "transport_unknown" };
  const usage = providerUsage([aborted], pricing);
  assert.equal(usage.completed, 0); assert.equal(usage.byStatus.transport_unknown, 1);
  assert.equal(usage.inputComplete, true); assert.equal(usage.inputTokens, 200);
  assert.equal(usage.outputTokens, 10); assert.equal(usage.estimatedUsd, .0000573);
  assert.equal(comparePairs([]).fullInputTokens, null);
});

test("cross-run authorization includes operator-stopped development and verifies pinned ledger", () => {
  const prior = { runId: "pilot", ledgerSha256: "pinned", operatorStop: { reason: "pilot stop" }, ledger: readLedger(events([{ ...request(1,"pilot-task","pruned",200), phase:"development", status:"transport_unknown" }])), pricing };
  const plan = { runId:"formal", newAuthorizedRequestCap:2, crossRunBudget:{authorizedNewTotal:2,priorReservedRequests:1,remainingThisRun:1,priorRuns:[{runId:"pilot",ledgerSha256:"pinned",reservedRequests:1}]} };
  const ledger = readLedger(events([request(1,"a","full")]));
  const result = crossRunAccounting({plan,ledger,pricing,priorRuns:[prior]});
  assert.deepEqual(result.issues,[]); assert.equal(result.budget.reserved,2); assert.equal(result.budget.remaining,0);
  assert.equal(result.provider.inputTokens,300); assert.equal(result.runs[0].state,"operator_stopped");
  assert.equal(result.runs[0].requestsByPhase.development,1);
  const overflow = crossRunAccounting({plan,ledger:readLedger(events([request(1,"a","full"),request(2,"a","full")])),pricing,priorRuns:[prior]});
  assert(overflow.issues.some(row=>row.includes("exceeded")));
  const corrupt = crossRunAccounting({plan,ledger,pricing,priorRuns:[{...prior,ledgerSha256:"changed"}]});
  assert(corrupt.issues.some(row=>row.includes("hash differs")));
  const missing = crossRunAccounting({plan,ledger,pricing});
  assert(missing.issues.some(row=>row.includes("Missing prior"))); assert.equal(missing.provider.inputTokens,null);
});

test("wire roles and actual narrowing remain separate from local rejected attempts", () => {
  const rows = [{...request(1,"a","pruned"),role:"assistant",appModelRequestId:"x",schemaBytes:900,toolNames:["read","bash"]},{...request(2,"a","pruned"),role:"maintenance",appModelRequestId:"y",schemaBytes:2,toolNames:[]}];
  const roles = wireRoleAccounting(rows,pricing);
  assert.equal(roles.assistant.reservations,1); assert.equal(roles.maintenance.inputTokens,100);
  assert.equal(roles.assistant.schemaBytes.total,900);
  const selections = [{role:"assistant",modelRequestId:"x",mode:"fallback",reason:"long_text",beforeCount:26,authorizedCount:26,afterCount:26},{role:"assistant",modelRequestId:"locally-rejected",mode:"selected",reason:"coding",beforeCount:26,authorizedCount:26,afterCount:4}];
  assert.equal(selectionAccounting(selections).assistant.beforeAfterHistogram["26->4"],1);
  assert.equal(selectionAccounting(selections).assistant.narrowingFraction,.5);
  const plan={runId:"fixture",newAuthorizedRequestCap:600,cases:[{instance_id:"a",repo:"r",purpose:"formal",requestLimit:24}]};
  const outcomes=[{instanceId:"a",arms:{pruned:{status:"settled",evaluationStatus:"graded",resolved:true,provider:{requests:2},applicationMetrics:{selections,modelRequests:[{id:"x",role:"assistant",status:"completed",usage:{input:100,output:10}},{id:"y",role:"maintenance",status:"completed",usage:{input:100,output:10}},{id:"locally-rejected",role:"assistant",status:"unknown"}]}}}}];
  const result=analyseData({plan,outcomes,ledger:readLedger(events(rows)),pricing});
  const pruned=result.cases.find(row=>row.arm==="pruned");
  assert.equal(pruned.pruningExposure.narrowedSelectionEvents,1); assert.equal(pruned.pruningExposure.providerRequestsWithNarrowedTools,0);
  assert.equal(pruned.accountingReconciliation.applicationHttpAttempts,3); assert.equal(pruned.provider.reservations,2);
});

test("invalid frozen fixtures stay visible but cannot count as official failures or token comparison", () => {
  const plan={runId:"fixture",newAuthorizedRequestCap:600,cases:[{instance_id:"a",repo:"r",purpose:"formal",requestLimit:24}]};
  const arm={status:"infrastructure_error",evaluationStatus:"invalid_fixture_preflight",resolved:false,provider:{requests:0}};
  const result=analyseData({plan,outcomes:[{instanceId:"a",arms:{full:arm,pruned:arm}}],ledger:readLedger(""),finish:{},pricing});
  assert.equal(result.formalSelectedPairs,1); assert.equal(result.formalObservedPairs,1); assert.equal(result.formalOfficiallyGradedPairs,0);
  assert.equal(result.groups.formal.full.infrastructureErrors,1); assert.equal(result.groups.formal.full.officialValidGrades,0); assert.equal(result.groups.formal.full.resolvedRateOfAssignedTasks,null);
  assert.equal(result.inputComparablePairedTasks.pairs,0);
  const retro=analyseData({plan,outcomes:[{instanceId:"a",arms:{full:{...arm,status:"settled",evaluationStatus:"empty_patch"},pruned:{...arm,status:"settled",evaluationStatus:"empty_patch"}}}],ledger:readLedger(""),fixturePreflight:{results:[{instance_id:"a",fixtureValid:false}]},pricing});
  assert.equal(retro.cases[0].recordedEvaluationStatus,"empty_patch"); assert.equal(retro.cases[0].evaluationStatus,"invalid_fixture_preflight"); assert.equal(retro.cases[0].resolved,null);
});

test("matching tool names and byte lengths never claim a measured exact wire schema hash", () => {
  const row={...request(1,"a","full"),role:"assistant",schemaBytes:1000,toolNames:["read","bash"]};
  const full=wireRoleAccounting([row],pricing), pruned=wireRoleAccounting([{...row,arm:"pruned",toolNames:["bash","read"]}],pricing);
  const same=schemaMetadataEvidence(full,pruned).assistant;
  assert.equal(same.sameToolNameSetVariants,true); assert.equal(same.sameSerializedByteLengthVariants,true); assert.equal(same.sameToolNameAndByteLengthVariants,true); assert.equal(same.exactWireSchemaJsonEquality,null);
  const changed=schemaMetadataEvidence(full,wireRoleAccounting([{...row,arm:"pruned",schemaBytes:999}],pricing)).assistant;
  assert.equal(changed.sameToolNameSetVariants,true); assert.equal(changed.sameSerializedByteLengthVariants,false); assert.equal(changed.sameToolNameAndByteLengthVariants,false);
  const missing=schemaMetadataEvidence(full,wireRoleAccounting([{...row,schemaBytes:undefined}],pricing)).assistant;
  assert.equal(missing.sameSerializedByteLengthVariants,null); assert.equal(missing.exactWireSchemaJsonEquality,null);
});
