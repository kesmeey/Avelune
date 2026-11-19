import test from "node:test";
import assert from "node:assert/strict";
import { fixture, sleep, failure, save, project } from "./experiment-common.mjs";
import { toolError } from "../src/tool-http.ts";
import path from "node:path";
import { createServer } from "node:http";
import { ControlApi } from "../src/control-api.ts";
test("attempts include validation, permissions, duplicate delivery, unknown writes and cancellation without private parameters", async () => {
    const f = fixture("attempt-metrics"), run = f.begin(), research = f.begin("research");
    let executions = 0;
    const request = (identity, name, params, callId) => ({ identity, name, params, callId });
    const privateText = "SYNTHETIC_PRIVATE_ATTEMPT_CONTENT";
    try {
        const invalid = request(run.identity, "remember", { text: privateText }, "invalid");
        await assert.rejects(f.tools.execute(invalid, async () => { executions++; return {}; }));
        await assert.rejects(f.tools.execute(request(research.identity, "remember", { text: privateText, kind: "fact", scope: "global" }, "denied"), async () => { executions++; return {}; }));
        const valid = request(run.identity, "remember", { text: privateText, kind: "fact", scope: "global" }, "duplicate");
        const action = async () => { executions++; await sleep(10); return { ok: true }; };
        await Promise.all([f.tools.execute(valid, action), f.tools.execute(valid, action)]);
        await f.tools.execute(valid, action);
        const uncertain = request(run.identity, "remember", { text: "unknown", kind: "fact", scope: "global" }, "unknown");
        const lost = async () => { executions++; await sleep(10); throw toolError("network", "LOST_RECEIPT", "synthetic", { outcome: "unknown" }); };
        const uncertainResults = await Promise.allSettled([f.tools.execute(uncertain, lost), f.tools.execute(uncertain, lost)]);
        assert(uncertainResults.every(r => r.status === "rejected"));
        await assert.rejects(f.tools.execute(request(run.identity, "synthetic_private_attempt_content", {}, "unknown-name"), async () => { executions++; return {}; }));
        const controller = new AbortController();
        controller.abort();
        await assert.rejects(f.tools.execute({ ...request(run.identity, "read", { path: "/project/file" }, "cancel"), signal: controller.signal }, async () => { executions++; return {}; }));
        const rows = f.db.sql.prepare("SELECT * FROM tool_attempts").all(), metrics = f.tools.metrics();
        assert.equal(rows.length, 9);
        assert.equal(metrics.attempts, 9);
        assert.equal(metrics.executions, 2);
        assert.equal(executions, 2);
        assert.equal(rows.filter(r => r.delivery === "joined").length, 2);
        assert.equal(rows.filter(r => r.delivery === "cached").length, 1);
        assert.equal(rows.filter(r => r.status === "rejected").length, 3);
        assert.equal(rows.filter(r => r.status === "unknown").length, 2);
        assert.equal(rows.filter(r => r.status === "cancelled").length, 1);
        assert.equal(rows.filter(r => r.error_code === "PERMISSION_DENIED").length, 1);
        assert.equal(rows.filter(r => r.error_code === "INVALID_ARGUMENT").length, 1);
        assert.equal(f.tools.metrics(research.id).attempts, 1);
        assert(!JSON.stringify(rows).includes(privateText));
        assert(!JSON.stringify(rows).includes("synthetic_private_attempt_content"));
        save(path.join(project, "docs/benchmarks/optimization-20261115-metrics.json"), { passed: true, metrics, rows, actualExecutions: executions, privateTextStored: false });
    }
    finally {
        await f.close();
    }
});
test("tool metrics HTTP endpoint scopes run credentials to their own run", async () => {
    const f = fixture("metrics-http"), first = f.begin(), second = f.begin();
    const api = new ControlApi({ database: f.db, memory: f.memory, runs: f.runs, owner: "synthetic-experiment", workspace: f.workspace, uploadDir: f.root, token: "synthetic-owner", model: () => ({}), settings: () => ({}), broadcast: () => { }, redact: x => x });
    const server = createServer(async (req, res) => { const url = new URL(req.url, "http://localhost"); if (!api.authenticate(req, url)) {
        res.writeHead(401);
        res.end("{}");
        return;
    } if (!await api.handle(req, res, url)) {
        res.writeHead(404);
        res.end("{}");
    } });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        await assert.rejects(api.tools.execute({ name: "remember", params: {}, identity: first.identity, callId: "bad" }, async () => ({})));
        const own = await fetch(base + "/api/tool-metrics", { headers: { "x-token": first.token } });
        assert.equal(own.status, 200);
        assert.equal((await own.json()).metrics.attempts, 1);
        const other = await fetch(base + "/api/tool-metrics?runId=" + second.id, { headers: { "x-token": first.token } });
        assert.equal(other.status, 403);
        const owner = await fetch(base + "/api/tool-metrics", { headers: { "x-token": "synthetic-owner" } });
        assert.equal(owner.status, 200);
        assert.equal((await owner.json()).metrics.attempts, 1);
    }
    finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await f.close();
    }
});
test("failed telemetry bookkeeping cannot replace a completed write receipt", async () => {
    const f = fixture("metrics-failure"), run = f.begin();
    let effects = 0;
    try {
        f.db.sql.exec("CREATE TRIGGER synthetic_metrics_failure BEFORE UPDATE OF status ON tool_attempts BEGIN SELECT RAISE(FAIL, 'synthetic metrics failure'); END;");
        const result = await f.tools.execute({ name: "remember", params: { kind: "fact", scope: "global", text: "synthetic" }, identity: run.identity, callId: "completed" }, async () => { effects++; return { ok: true }; });
        assert.deepEqual(result, { ok: true });
        assert.equal(effects, 1);
        assert.equal(f.db.sql.prepare("SELECT status FROM tool_operations").get().status, "completed");
        assert.equal(f.tools.metrics().collectionWriteFailures, 1);
    }
    finally {
        await f.close();
    }
});
test("cancelled in-flight writes retain unknown outcome and SDK names are metadata-safe", async () => {
    const f = fixture("metrics-cancelled-write"), run = f.begin(), controller = new AbortController();
    let effects = 0;
    try {
        const result = f.tools.execute({ name: "remember", params: { kind: "fact", scope: "global", text: "synthetic" }, identity: run.identity, callId: "cancel-write", signal: controller.signal }, async () => { effects++; await sleep(25); return { ok: true }; });
        await sleep(2);
        controller.abort();
        await assert.rejects(result);
        await sleep(30);
        const attempt = f.db.sql.prepare("SELECT status,error_code,executed FROM tool_attempts").get();
        assert.equal(effects, 1);
        assert.equal(attempt.status, "unknown");
        assert.equal(attempt.error_code, "CANCELLED");
        assert.equal(attempt.executed, 1);
        f.db.sql.prepare("INSERT INTO tool_invocations VALUES(?,?,?,'failed',?,NULL,'{}')").run(run.id, "sdk-bad", "synthetic_private_attempt_content", new Date().toISOString());
        const metrics = f.tools.metrics(run.id);
        assert.equal(metrics.runtimeObservedCalls, 1);
        assert.equal(metrics.runtimeGroups[0].name, "unknown");
        assert(!JSON.stringify(metrics).includes("synthetic_private_attempt_content"));
        assert(!("collectionWriteFailures" in metrics));
    }
    finally {
        await f.close();
    }
});
