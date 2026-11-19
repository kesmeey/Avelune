import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SWEModelMeter } from "./swe-model-proxy.mjs";
import { runSWEApp } from "./swe-app-runner.mjs";

const root = path.resolve(import.meta.dirname, ".."), previous = "D:/gal/personal-agent-swe-20261117";
const base = path.join(previous, "bench/swe");
const plan = JSON.parse(fs.readFileSync(path.join(root, "bench/token-optimization/live-plan.json"), "utf8"));
const task = JSON.parse(fs.readFileSync(path.join(base, "tasks.json"), "utf8")).find(row => row.instance_id === "marshmallow-code__marshmallow-1359");
const { prepareSWEWorkspace } = await import(pathToFileURL(path.join(previous, "scripts/swe-images.mjs")).href);
// Synthetic ledgers deliberately live outside runs/, so they never consume or
// reset the real-provider authorization ledger.
const caseRoot = path.join(base, "token-efficiency-offline-smoke-v1"), workspace = path.join(caseRoot, "workspace");
fs.mkdirSync(caseRoot, { recursive: true });
let seen = 0;
const meter = new SWEModelMeter({ directory: path.join(caseRoot, "meter"), limit: 30,
  provider: { modelId: "synthetic", endpoint: "https://synthetic.invalid/never-called", key: "synthetic-only", pricing: { input: 0, cacheRead: 0, output: 0 } },
  fetchImpl: async (_url, options) => {
    const body = JSON.parse(options.body), all = JSON.stringify(body.messages), tools = body.messages.filter(message => message.role === "tool").length;
    let call, text;
    if (all.includes("从用户原始输入提取")) text = "[]";
    else if (all.includes("你正在独立验收")) {
      if (!tools) call = { name: "bash", arguments: JSON.stringify({ command: 'python -c "from pathlib import Path; import marshmallow; assert Path(\'swe-smoke.txt\').read_text()==\'ok\\n\'; assert Path(\'/testbed/swe-smoke.txt\').read_text()==\'ok\\n\'; print(\'SWE_REVIEW_OK\')"' }) };
      else text = JSON.stringify({ verdict: "passed", summary: "Python and file assertions passed", checks: ["SWE_REVIEW_OK"], requiredTestsPassed: true, failures: [] });
    } else if (all.includes("完成下面已授权任务")) {
      if (!tools) call = { name: "write", arguments: JSON.stringify({ path: "/project/swe-smoke.txt", content: "ok\n" }) };
      else if (tools <= 9) call = { name: "bash", arguments: JSON.stringify({ command: 'python -c "from pathlib import Path; import marshmallow; assert Path(\'swe-smoke.txt\').read_text()==\'ok\\n\'; print(\'progress \'*1000); print(\'SWE_WORKER_OK\')"' }) };
      else text = "Created swe-smoke.txt and verified Python/file assertions; repeated diagnostic outputs are complete.";
    } else {
      if (!tools) call = { name: "agent_dispatch", arguments: JSON.stringify({ task: "Create swe-smoke.txt containing ok and a newline; use Python to import marshmallow and verify its contents.", cwd: "/project", worker: "pi" }) };
      else text = "Background coding task dispatched.";
    }
    if (call && !body.tools?.some(tool => tool.function?.name === call.name)) throw Error("Synthetic model requested a tool absent from the offered definitions");
    const id = "synthetic-" + ++seen;
    const delta = call ? { role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: call }] } : { role: "assistant", content: text };
    const content = [{ id, model: "synthetic", choices: [{ index: 0, delta, finish_reason: null }] },
      { id, model: "synthetic", choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }], usage: { prompt_tokens: 30, prompt_cache_hit_tokens: 0, completion_tokens: 10, total_tokens: 40 } }]
      .map(value => "data: " + JSON.stringify(value) + "\n\n").join("") + "data: [DONE]\n\n";
    return new Response(content, { status: 200, headers: { "content-type": "text/event-stream" } });
  } });
await meter.listen();
try {
  const environment = await prepareSWEWorkspace({ task, workspace, cacheRoot: path.join(base, "images") });
  const allocation = meter.register("synthetic", { limit: 30, phase: "offline-synthetic", instanceId: task.instance_id, arm: "optimized" });
  const app = await runSWEApp({ projectRoot: plan.variants.optimized.projectRoot, caseRoot, workspace, arm: "pruned", shellImage: environment.shellImage,
    proxyUrl: allocation.baseUrl, modelId: "synthetic", maxModelCalls: 30, maxOutputTokens: 2048, timeoutMs: 180000, nodeExecutable: process.execPath,
    prompt: "Use the background coding worker to create swe-smoke.txt containing ok and a newline. Verify with Python and an independent review." });
  await meter.settle(allocation.key); allocation.close();
  const projections = [], sessionDirectory = path.join(caseRoot, "app/memory/worker-sessions");
  for (const name of fs.readdirSync(sessionDirectory)) {
    for (const row of fs.readFileSync(path.join(sessionDirectory, name), "utf8").trim().split(/\r?\n/).map(JSON.parse))
      if (row.type === "custom" && row.customType === "worker_context_projection") projections.push(row.data);
  }
  const passed = app.status === "settled" && app.appSelfReportedPassed && app.cleanup?.confirmed && projections.some(row => row.replacedResults > 0);
  const summary = { passed, paidRequests: 0, model: "scripted synthetic SSE; never forwarded externally", status: app.status, selfReportedPassed: app.appSelfReportedPassed,
    cleanup: app.cleanup, syntheticProviderRequests: meter.summary().requests, historyProjectionEvents: projections.length, projections,
    purpose: "Actual SDK worker loop, bounded shell results, archived history projection, independent reviewer, patch capture and cleanup; not a model benchmark score" };
  const output = path.join(root, "docs/benchmarks/token-efficiency-20261117/offline-integration.json");
  fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify({ passed, paidRequests: 0, syntheticProviderRequests: summary.syntheticProviderRequests, historyProjectionEvents: projections.length, status: app.status, selfReportedPassed: app.appSelfReportedPassed, cleanupConfirmed: app.cleanup?.confirmed }));
  if (!passed) process.exitCode = 1;
} finally { await meter.close(); }
