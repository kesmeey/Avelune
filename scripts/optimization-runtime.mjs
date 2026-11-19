import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { project, save, hash, stats, rate } from "./experiment-common.mjs";
const output = path.join(project, "docs/benchmarks/optimization-20261115-runtime.json");
const report = { kind: "synthetic-runtime-experiments", startedAt: new Date().toISOString(), environment: { node: process.version, platform: process.platform, paidRequests: 0 }, methodology: { provider: "Loopback synthetic SSE. Tool choices and token usage are scripted; not model quality or real token cost.", runtime: "JSON/RPC benchmark is an isolated runner microbenchmark. Workflow runs real application, Docker, PA, worker and reviewer on disposable fixtures.", workflowTrials: 3 }, workflows: [], errors: [] };
async function runProbe(name, source, environment = {}) {
    const file = path.join(project, "scripts", ".experiment-probe-" + name + "-" + process.pid + ".mjs"), log = path.join(project, "docs/benchmarks/optimization-20261115-" + name + ".log");
    fs.writeFileSync(file, source, { flag: "wx" });
    const fd = fs.openSync(log, "w");
    try {
        return await new Promise(resolve => { const child = spawn(process.execPath, [file], { cwd: project, env: { ...process.env, ...environment }, stdio: ["ignore", fd, fd], windowsHide: true }); child.once("error", () => resolve(-1)); child.once("exit", code => resolve(code)); });
    }
    finally {
        fs.closeSync(fd);
        fs.unlinkSync(file);
    }
}
const baseline = fs.readFileSync(path.join(project, "scripts/runtime-benchmark.mjs"), "utf8");
if ((baseline.match(/i < 3/g) ?? []).length !== 2 || !baseline.includes("docs/benchmarks/runtime-local.json"))
    throw Error("Runtime baseline anchors changed");
report.baselineSourceHash = hash(baseline);
const micro = baseline.replaceAll("i < 3", "i < 21").replace("docs/benchmarks/runtime-local.json", "docs/benchmarks/optimization-20261115-runner-raw.json");
const microCode = await runProbe("runner", micro);
if (microCode === 0) {
    const raw = JSON.parse(fs.readFileSync(path.join(project, "docs/benchmarks/optimization-20261115-runner-raw.json"), "utf8"));
    report.runner = { ...raw, jsonLatencyMs: stats(raw.json.map(x => x.durationMs)), rpcColdMs: raw.rpc[0]?.durationMs, rpcWarmLatencyMs: stats(raw.rpc.slice(1).map(x => x.durationMs)), warmMeanSpeedup: stats(raw.json.map(x => x.durationMs)).mean / stats(raw.rpc.slice(1).map(x => x.durationMs)).mean };
}
else
    report.errors.push({ kind: "runner", exitCode: microCode });
save(output, report);
const original = fs.readFileSync(path.join(project, "scripts/completion-workflow-selftest.mjs"), "utf8");
report.workflowSourceHash = hash(original);
const before = "    } finally {\n      db?.close();";
if (!original.includes(before))
    throw Error("Workflow experiment anchor changed");
const metrics = `
      const modelRows=db.prepare("SELECT run_id,status,usage,cost,started_at,finished_at FROM model_http_requests").all();
      const toolsMeasured=db.prepare("SELECT name,status,created_at,updated_at FROM tool_operations").all();
      const roles=Object.fromEntries(db.prepare("SELECT id,kind FROM runs").all().map(r=>[r.id,r.kind]));
      experimentReport={passed:true,wallMs:Date.now()-experimentStartedAt,requestId:accepted.request.id,
        reviewStatus:job.reviewStatus,workflowStatus:job.status,outputFileCorrect:true,
        secretMarkerForwarded:observed.some(item=>/SYNTHETIC_PRIVATE_CREDENTIAL|run_[A-Za-z0-9_-]{40}/.test(item.body)),
        modelRequests:modelRows.map(r=>({role:roles[r.run_id],status:r.status,durationMs:r.finished_at?Date.parse(r.finished_at)-Date.parse(r.started_at):null,syntheticUsage:r.usage?JSON.parse(r.usage):null})),
        tools:toolsMeasured.map(r=>({name:r.name,status:r.status,durationMs:Date.parse(r.updated_at)-Date.parse(r.created_at)})),
        notifications:Number(db.prepare("SELECT count(*) n FROM notifications").get().n),
        goals:db.prepare("SELECT status,count(*) n FROM task_goals GROUP BY status").all(),
        runtimes:instances.map(i=>({backend:i.backend,rootReadOnly:JSON.parse(i.policy).actual.rootReadOnly})),
        observedRequestsByRole:Object.fromEntries([...new Set(observed.map(i=>i.kind))].map(kind=>[kind,observed.filter(i=>i.kind===kind).length]))};
`;
for (let index = 0; index < 3; index++) {
    const trialOutput = path.join(project, "docs/benchmarks/optimization-20261115-workflow-" + index + ".json");
    const prefix = `let experimentReport={passed:false}; const experimentStartedAt=Date.now();\n`;
    const probe = prefix + original.replace(before, metrics + before).replace("          assert(\n            resources.every", `          experimentReport.cleanedRuntimes=resources.filter(r=>r.status==="cleaned").length; experimentReport.totalRuntimes=resources.length;\n          assert(\n            resources.every`).replace('      rmSync(root, { recursive: true, force: true });', `      if(!path.basename(root).startsWith("pa-workflow-"))throw Error("unexpected fixture path");\n      rmSync(root, { recursive: true, force: true });\n      writeFileSync(process.env.PA_EXPERIMENT_REPORT,JSON.stringify(experimentReport,null,2)+"\\n");`);
    const exitCode = await runProbe("workflow-" + index, probe, { PA_EXPERIMENT_REPORT: trialOutput });
    const row = fs.existsSync(trialOutput) ? JSON.parse(fs.readFileSync(trialOutput, "utf8")) : { passed: false };
    row.exitCode = exitCode;
    row.passed = row.passed && exitCode === 0;
    report.workflows.push(row);
    save(output, report);
    console.log(JSON.stringify({ trial: index, passed: row.passed, wallMs: row.wallMs, modelRequests: row.modelRequests?.length }));
    if (exitCode !== 0) {
        report.errors.push({ kind: "workflow", trial: index, exitCode });
        break;
    }
}
report.finishedAt = new Date().toISOString();
report.summary = { workflows: rate(report.workflows.filter(r => r.passed).length, report.workflows.length), workflowWallMs: stats(report.workflows.map(r => r.wallMs)), toolCounts: Object.fromEntries([...new Set(report.workflows.flatMap(r => (r.tools ?? []).map(t => t.name)))].map(name => [name, report.workflows.reduce((n, r) => n + (r.tools ?? []).filter(t => t.name === name).length, 0)])), cleanedRuntimes: report.workflows.reduce((n, r) => n + (r.cleanedRuntimes ?? 0), 0), totalRuntimes: report.workflows.reduce((n, r) => n + (r.totalRuntimes ?? 0), 0) };
save(output, report);
console.log(JSON.stringify({ output, summary: report.summary, errors: report.errors }, null, 2));
if (report.errors.length)
    process.exitCode = 1;
