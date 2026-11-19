import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import { ToolService } from "../src/tool-service.ts";
import { requestToolJson, withToolScope, toolError } from "../src/tool-http.ts";
import { ExecutionMonitor } from "../src/execution-monitor.ts";
import { toolContracts } from "../src/tool-contracts.ts";
import { project, clock, sleep, stats, rate, save, fixture, failure, collectDefinitions } from "./experiment-common.mjs";
const report = { kind: "offline-engineering-experiments", startedAt: new Date().toISOString(), environment: { node: process.version, platform: process.platform, paidRequests: 0 }, methodology: { perCaseTrials: 30, definitions: "Project production services; injected actions are synthetic. No LLM choice accuracy is inferred from replay.", latency: "Milliseconds from API submission to settled promise, includes locks and queueing.", percentile: "nearest rank" }, sections: {}, failures: [] };
const out = path.join(project, "docs/benchmarks/optimization-20261115-offline.json");
async function section(name, run) {
    const started = clock();
    try {
        report.sections[name] = await run();
        console.log(name + ": done");
    }
    catch (error) {
        report.failures.push({ section: name, ...failure(error), message: String(error.message).slice(0, 500) });
        console.log(name + ": FAILED");
    }
    save(out, report);
}
await section("inventory", async () => {
    const definitions = await collectDefinitions();
    return { contracts: toolContracts.length, declaredByNature: Object.fromEntries(["query", "write", "external"].map(k => [k, toolContracts.filter(t => t.nature === k).length])), runtimeDefinitions: definitions.length, definitionBytes: Buffer.byteLength(JSON.stringify(definitions)), names: definitions.map(t => t.function.name) };
});
await section("valid_calls", async () => {
    const f = fixture("valid"), samples = [], counts = {};
    try {
        const run = f.begin();
        for (let i = 0; i < 30; i++)
            for (const name of ["web_search", "remember"]) {
                const submitted = clock();
                let entered = 0;
                const params = name === "remember" ? { kind: "fact", scope: "project", text: "synthetic-fact-" + i } : { query: "synthetic-query-" + i };
                const result = await f.tools.execute({ name, params, identity: run.identity, callId: name + i }, async () => { entered++; return name === "remember" ? f.memory.remember({ kind: "project", text: params.text, projectPath: f.workspace, sourceId: "source:" + i }) : { results: [{ title: "synthetic " + i }] }; });
                counts[name] = (counts[name] ?? 0) + 1;
                samples.push({ name, elapsedMs: clock() - submitted, executions: entered, ok: name === "remember" ? result.body === params.text : Array.isArray(result.results) });
            }
        f.runs.finish(run, { ok: true });
        return { success: rate(samples.filter(s => s.ok).length, samples.length), counts, latencyByTool: Object.fromEntries(Object.keys(counts).map(n => [n, stats(samples.filter(s => s.name === n).map(s => s.elapsedMs))])), samples };
    }
    finally {
        await f.close();
    }
});
await section("input_validation", async () => {
    const f = fixture("validation"), rows = [];
    let effects = 0;
    try {
        const run = f.begin();
        const invalid = [{ name: "web_search", params: { query: 17 } }, { name: "web_read", params: { url: [] } }, { name: "remember", params: { text: "missing fields" } }, { name: "read", params: { path: 42 } }, { name: "write", params: { path: "/project/x" } }, { name: "edit", params: { path: "/project/x", oldText: "x", newText: 3 } }];
        for (let i = 0; i < 30; i++) {
            const sample = invalid[i % invalid.length];
            let error;
            try {
                await f.tools.execute({ ...sample, identity: run.identity, callId: "invalid" + i }, async () => { effects++; return {}; });
            }
            catch (e) {
                error = failure(e);
            }
            rows.push({ name: sample.name, rejected: error?.code === "INVALID_ARGUMENT", error });
        }
        const persisted = Number(f.db.sql.prepare("SELECT count(*) n FROM tool_operations").get().n);
        f.runs.finish(run, { ok: true });
        return { rejection: rate(rows.filter(r => r.rejected).length, rows.length), sideEffects: effects, persistedOperations: persisted, observation: "Rejected parameters are not represented in tool_operations; counting that table alone omits these attempts.", samples: rows };
    }
    finally {
        await f.close();
    }
});
await section("result_validation", async () => {
    const f = fixture("result"), rows = [];
    try {
        const run = f.begin();
        for (let i = 0; i < 30; i++) {
            let error;
            try {
                await f.tools.execute({ name: "web_search", params: { query: "q" + i }, identity: run.identity, callId: "bad-result" + i }, async () => i % 2 ? 17 : null);
            }
            catch (e) {
                error = failure(e);
            }
            rows.push({ rejected: error?.code === "INVALID_TOOL_RESULT", error });
        }
        f.runs.finish(run, { ok: true });
        return { rejection: rate(rows.filter(x => x.rejected).length, rows.length), samples: rows };
    }
    finally {
        await f.close();
    }
});
await section("permission_rejection", async () => {
    const f = fixture("permissions"), rows = [];
    let effects = 0;
    try {
        const run = f.begin("research");
        for (let i = 0; i < 30; i++) {
            const name = i % 2 ? "write" : "remember", params = name === "write" ? { path: "/project/denied.txt", content: "synthetic" } : { kind: "fact", scope: "global", text: "denied" };
            let error;
            try {
                await f.tools.execute({ name, params, identity: run.identity, callId: "denied" + i }, async () => { effects++; return {}; });
            }
            catch (e) {
                error = failure(e);
            }
            rows.push({ rejected: !!error, error });
        }
        const decisions = f.db.sql.prepare("SELECT allowed,count(*) n FROM policy_decisions GROUP BY allowed").all();
        f.runs.finish(run, { ok: true });
        return { rejection: rate(rows.filter(x => x.rejected).length, rows.length), sideEffects: effects, decisions, samples: rows };
    }
    finally {
        await f.close();
    }
});
await section("idempotency", async () => {
    const f = fixture("idempotency"), rows = [];
    let effects = 0;
    try {
        const run = f.begin();
        for (let i = 0; i < 30; i++) {
            const request = { name: "remember", params: { kind: "fact", scope: "global", text: "same-write-" + i, value: { nested: { value: i } } }, identity: run.identity, callId: "same" + i };
            const action = async () => { await sleep(2); effects++; return { effect: i }; };
            const [a, b] = await Promise.all([f.tools.execute(request, action), f.tools.execute(request, action)]);
            const c = await f.tools.execute(request, action);
            let conflict;
            try {
                await f.tools.execute({ ...request, params: { ...request.params, value: { nested: { value: i + 1 } } } }, action);
            }
            catch (e) {
                conflict = failure(e);
            }
            rows.push({ consistent: JSON.stringify(a) === JSON.stringify(b) && JSON.stringify(a) === JSON.stringify(c), conflictRejected: conflict?.code === "CALL_ID_CONFLICT" });
        }
        f.runs.finish(run, { ok: true });
        return { trials: 30, duplicateRequests: 90, actualExecutions: effects, preventedExecutions: 90 - effects, dedupeCorrect: rate(rows.filter(x => x.consistent).length, 30), parameterConflictRejection: rate(rows.filter(x => x.conflictRejected).length, 30), samples: rows };
    }
    finally {
        await f.close();
    }
});
await section("unknown_write_and_restart", async () => {
    const f = fixture("unknown"), rows = [];
    let effects = 0;
    try {
        for (let i = 0; i < 30; i++) {
            const run = f.begin(), request = { name: "remember", params: { kind: "fact", scope: "global", text: "unknown" + i }, identity: run.identity, callId: "uncertain" };
            let first, retry, newId;
            try {
                await f.tools.execute(request, async () => { effects++; throw toolError("network", "SYNTHETIC_RECEIPT_LOST", "synthetic receipt lost", { outcome: "unknown" }); });
            }
            catch (e) {
                first = failure(e);
            }
            const restarted = new ToolService(f.db, f.policy, x => x, path.join(f.root, "artifacts"));
            try {
                await restarted.execute(request, async () => { effects++; return {}; });
            }
            catch (e) {
                retry = failure(e);
            }
            try {
                await restarted.execute({ ...request, callId: "new-id" }, async () => { effects++; return {}; });
            }
            catch (e) {
                newId = failure(e);
            }
            rows.push({ unknown: first?.outcome === "unknown", sameIdBlocked: retry?.code === "OUTCOME_UNKNOWN", newIdBlocked: newId?.code === "RECOVERY_REQUIRED" });
            f.runs.finish(run, { ok: false });
        }
        return { trials: 30, actualExecutions: effects, recoveryRecords: Number(f.db.sql.prepare("SELECT count(*) n FROM recovery_items").get().n), sameIdProtection: rate(rows.filter(x => x.sameIdBlocked).length, 30), newIdProtection: rate(rows.filter(x => x.newIdBlocked).length, 30), restartScope: "ToolService re-instantiation against the same SQLite store; not a whole-OS crash test.", samples: rows };
    }
    finally {
        await f.close();
    }
});
await section("query_concurrency", async () => {
    const f = fixture("concurrency");
    try {
        const run = f.begin(), results = {};
        for (const parallel of [false, true]) {
            let active = 0, peak = 0;
            const rows = [];
            const batchStart = clock();
            const one = async (i) => { const start = clock(); let actionStart, actionEnd; await f.tools.execute({ name: "web_search", params: { query: (parallel ? "parallel" : "serial") + i }, identity: run.identity, callId: (parallel ? "p" : "s") + i }, async () => { actionStart = clock(); active++; peak = Math.max(peak, active); await sleep(10); active--; actionEnd = clock(); return { results: [] }; }); rows.push({ totalMs: clock() - start, queueMs: actionStart - start, actionMs: actionEnd - actionStart }); };
            if (parallel)
                await Promise.all(Array.from({ length: 40 }, (_, i) => one(i)));
            else
                for (let i = 0; i < 40; i++)
                    await one(i);
            results[parallel ? "parallel" : "sequential"] = { trials: 40, totalMs: clock() - batchStart, peakExecuting: peak, totalLatency: stats(rows.map(x => x.totalMs)), queueLatency: stats(rows.map(x => x.queueMs)), actionLatency: stats(rows.map(x => x.actionMs)), samples: rows };
        }
        f.runs.finish(run, { ok: true });
        return { ...results, speedup: results.sequential.totalMs / results.parallel.totalMs, workload: "40 independent synthetic 10ms queries; resource cap is 4. Not external-service throughput." };
    }
    finally {
        await f.close();
    }
});
await section("output_artifacts", async () => {
    const f = fixture("output"), rows = [];
    try {
        const run = f.begin();
        for (const chars of [1000, 32000, 200000])
            for (let i = 0; i < 5; i++) {
                const raw = { body: "中".repeat(chars) }, before = Buffer.byteLength(JSON.stringify(raw)), result = await f.tools.execute({ name: "web_read", params: { url: `https://synthetic.invalid/${chars}/${i}` }, identity: run.identity, callId: chars + "-" + i }, async () => raw), after = Buffer.byteLength(JSON.stringify(result));
                const artifact = result.artifactId ? f.db.sql.prepare("SELECT path FROM artifacts WHERE id=?").get(result.artifactId) : undefined;
                rows.push({ chars, beforeBytes: before, afterBytes: after, reduction: 1 - after / before, truncated: !!result.truncated, artifactComplete: artifact ? fs.readFileSync(artifact.path, "utf8") === JSON.stringify(raw) : null });
            }
        f.runs.finish(run, { ok: true });
        return { samples: rows, largeOutputByteReduction: stats(rows.filter(x => x.truncated).map(x => x.reduction)), completeArtifacts: rate(rows.filter(x => x.truncated && x.artifactComplete).length, rows.filter(x => x.truncated).length), note: "Byte reduction is measured, not token savings." };
    }
    finally {
        await f.close();
    }
});
await section("loop_guards", async () => {
    const rows = [];
    for (let i = 0; i < 30; i++) {
        const monitor = new ExecutionMonitor({ maxRepeatedToolFailures: 5 }), changed = new ExecutionMonitor({ maxRepeatedToolFailures: 5 });
        let stopped;
        for (let j = 0; j < 5; j++) {
            monitor.observe({ type: "tool_execution_start", toolCallId: "f" + j, toolName: "read", args: { path: "same" } });
            stopped = monitor.observe({ type: "tool_execution_end", toolCallId: "f" + j, toolName: "read", isError: true, result: { error: "same" } });
        }
        let falseStop = false;
        for (let j = 0; j < 10; j++) {
            changed.observe({ type: "tool_execution_start", toolCallId: "c" + j, toolName: "read", args: { path: "page-" + j } });
            falseStop ||= !!changed.observe({ type: "tool_execution_end", toolCallId: "c" + j, toolName: "read", isError: true, result: { error: "same" } });
        }
        rows.push({ blocked: stopped === "repeated_tool_failure", changingArgumentsNotBlocked: !falseStop });
    }
    return { failureLoopProtection: rate(rows.filter(x => x.blocked).length, 30), progressFalseBlocks: rows.filter(x => !x.changingArgumentsNotBlocked).length, samples: rows };
});
await section("http_retry_and_unknown", async () => {
    const observed = new Map(), effects = new Map();
    const server = createServer(async (req, res) => {
        const id = new URL(req.url, "http://localhost").pathname;
        observed.set(id, (observed.get(id) ?? 0) + 1);
        for await (const _ of req) { }
        const n = observed.get(id);
        if (id.includes("write-lost")) {
            effects.set(id, (effects.get(id) ?? 0) + 1);
            res.writeHead(503, { "content-type": "application/json" });
            res.end('{"message":"synthetic lost receipt"}');
        }
        else if (n === 1) {
            res.writeHead(id.includes("limited") ? 429 : 503, { "content-type": "application/json", "retry-after": "0" });
            res.end('{}');
        }
        else {
            if (id.includes("limited"))
                effects.set(id, (effects.get(id) ?? 0) + 1);
            res.writeHead(200, { "content-type": "application/json" });
            res.end('{"ok":true}');
        }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`, rows = [];
    try {
        for (const kind of ["read-retry", "write-lost", "write-limited"]) {
            for (let start = 0; start < 30; start += 5)
                await Promise.all(Array.from({ length: 5 }, async (_, offset) => {
                    const id = `/${kind}-${start + offset}`, at = clock();
                    let result, error;
                    try {
                        result = await requestToolJson(base + id, { method: kind === "read-retry" ? "GET" : "POST", body: kind === "read-retry" ? undefined : { synthetic: true }, replay: kind === "read-retry" ? "safe" : "unsafe", timeoutMs: 5000 });
                    }
                    catch (e) {
                        error = failure(e);
                    }
                    rows.push({ kind, attempts: observed.get(id), effects: effects.get(id) ?? 0, ok: result?.ok === true, error, latencyMs: clock() - at });
                }));
        }
        return { readRecovery: rate(rows.filter(x => x.kind === "read-retry" && x.ok && x.attempts === 2).length, 30), unsafeWritesNotRetried: rate(rows.filter(x => x.kind === "write-lost" && x.attempts === 1 && x.effects === 1 && x.error?.outcome === "unknown").length, 30), rejected429WriteRecovery: rate(rows.filter(x => x.kind === "write-limited" && x.ok && x.attempts === 2 && x.effects === 1).length, 30), transportRequests: [...observed.values()].reduce((a, b) => a + b, 0), samples: rows };
    }
    finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});
const s = report.sections;
report.finishedAt = new Date().toISOString();
report.passed = report.failures.length === 0
    && s.valid_calls?.success.passed === 60
    && s.input_validation?.rejection.passed === 30 && s.input_validation.sideEffects === 0
    && s.result_validation?.rejection.passed === 30
    && s.permission_rejection?.rejection.passed === 30 && s.permission_rejection.sideEffects === 0
    && s.idempotency?.actualExecutions === 30 && s.idempotency.dedupeCorrect.passed === 30 && s.idempotency.parameterConflictRejection.passed === 30
    && s.unknown_write_and_restart?.actualExecutions === 30 && s.unknown_write_and_restart.sameIdProtection.passed === 30 && s.unknown_write_and_restart.newIdProtection.passed === 30
    && s.query_concurrency?.parallel.peakExecuting <= 4
    && s.output_artifacts?.completeArtifacts.rate === 1
    && s.loop_guards?.failureLoopProtection.passed === 30 && s.loop_guards.progressFalseBlocks === 0
    && s.http_retry_and_unknown?.readRecovery.passed === 30 && s.http_retry_and_unknown.unsafeWritesNotRetried.passed === 30 && s.http_retry_and_unknown.rejected429WriteRecovery.passed === 30;
save(out, report);
console.log(JSON.stringify({ report: out, passed: report.passed, sections: Object.keys(report.sections), failures: report.failures }, null, 2));
if (!report.passed)
    process.exitCode = 1;
