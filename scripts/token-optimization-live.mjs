import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { SWEModelMeter, loadSWEProvider } from "./swe-model-proxy.mjs";
import { runSWEApp } from "./swe-app-runner.mjs";
import { readLedger, providerUsage } from "./swe-analysis.mjs";

const root = path.resolve(import.meta.dirname, ".."), args = process.argv.slice(2);
const arg = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const previous = path.resolve(arg("--previous-workspace", "D:/gal/personal-agent-swe-20261117"));
const previousBase = path.join(previous, "bench/swe"), runId = "token-efficiency-20261117-v1";
const runRoot = path.join(previousBase, "runs", runId), ownBase = path.join(root, "bench/token-optimization");
const planFile = path.join(ownBase, "live-plan.json");
const sha = value => createHash("sha256").update(value).digest("hex");
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n"); };
function sources(directory) {
  const hashes = {};
  const walk = area => { for (const entry of fs.readdirSync(path.join(directory, area), { withFileTypes: true })) {
    const file = area + "/" + entry.name;
    if (entry.isDirectory()) walk(file); else if (entry.isFile()) hashes[file] = sha(fs.readFileSync(path.join(directory, file)));
  } };
  for (const area of ["src", "runtime", "workspace/.pi/extensions"]) walk(area);
  hashes["app/runtime.mjs"] = sha(fs.readFileSync(path.join(directory, "app/runtime.mjs")));
  return hashes;
}
function priorLedgers() {
  return fs.readdirSync(path.join(previousBase, "runs"), { withFileTypes: true }).filter(row => row.isDirectory() && row.name !== runId)
    .flatMap(row => {
      const file = path.join(previousBase, "runs", row.name, "meter/requests.jsonl");
      if (!fs.existsSync(file)) return [];
      const text = fs.readFileSync(file, "utf8"), ledger = readLedger(text);
      if (ledger.issues.length || ledger.incompleteTrailingLine || ledger.requests.some(item => item.status === "unsettled")) throw Error("Prior experiment ledger is not settled");
      return [{ runId: row.name, ledgerSha256: sha(text), requests: ledger.reservationEvents }];
    });
}
function executionScripts() {
  const files = [
    ...["token-optimization-live.mjs", "swe-model-proxy.mjs", "swe-app-runner.mjs", "swe-analysis.mjs"].map(name => path.join(root, "scripts", name)),
    ...["swe-images.mjs", "swe-official-eval.py"].map(name => path.join(previous, "scripts", name)),
  ];
  return Object.fromEntries(files.map(file => [file, sha(fs.readFileSync(file))]));
}
if (args.includes("--prepare")) {
  if (fs.existsSync(planFile) || fs.existsSync(runRoot)) throw Error("Existing frozen optimization experiment retained; no implicit rerun");
  const oldPlan = read(path.join(previousBase, "runs/swe-tools-20261117-v2/plan.json"));
  const oldSources = sources(previous);
  for (const [file, expected] of Object.entries(oldPlan.source)) if (oldSources[file] !== expected) throw Error("Baseline no longer matches previous frozen source: " + file);
  const preflight = read(path.join(previousBase, "selected-preflight-v2.json"));
  const tasks = oldPlan.cases.filter(task => task.purpose === "formal" && preflight.results.find(row => row.instance_id === task.instance_id)?.fixtureValid).slice(0, 2);
  if (tasks.length !== 2) throw Error("Two original-prefix valid fixtures required");
  const priors = priorLedgers(), spent = priors.reduce((n, row) => n + row.requests, 0);
  if (spent + 96 > 600) throw Error("The original additional 600-request authorization cannot cover this plan");
  const optimized = path.join(ownBase, "optimized-source");
  if (fs.existsSync(optimized)) throw Error("Existing optimized source retained");
  fs.mkdirSync(optimized, { recursive: true });
  for (const area of ["src", "runtime", "workspace/.pi/extensions"]) fs.cpSync(path.join(root, area), path.join(optimized, area), { recursive: true });
  fs.mkdirSync(path.join(optimized, "app")); fs.copyFileSync(path.join(root, "app/runtime.mjs"), path.join(optimized, "app/runtime.mjs"));
  fs.symlinkSync(path.join(root, "node_modules"), path.join(optimized, "node_modules"), "junction");
  const initial = read(path.join(root, "optimization-baseline.json"));
  for (const name of ["tool-selection.ts", "model-gateway.ts", "sandbox.ts", "control-api.ts"]) {
    const file = "src/" + name, base = path.join(ownBase, "original-adapter-files", name), ours = path.join(optimized, file), theirs = path.join(previous, file);
    if (sha(fs.readFileSync(base)) !== initial.files.find(row => row.path === file)?.sha256) throw Error("Adapter base differs from optimization baseline");
    // Merge common SWE isolation adapters into the product change without
    // replacing modified product files or changing the frozen baseline.
    const merged = execFileSync("git", ["merge-file", "-p", ours, base, theirs], { encoding: "utf8", windowsHide: true });
    fs.writeFileSync(ours, merged);
  }
  const plan = { runId, status: "frozen-before-new-inference", authorizedAdditionalTotal: 600, priorRuns: priors, priorRequests: spent, remaining: 600 - spent, maximumNewRequests: 96,
    purpose: "Supplemental two-task before/after check of context/output/handoff changes; not a full SWE score or a task-pruning ablation",
    selection: "First two environment-valid tasks in the previously frozen formal order; no replacement based on new outcomes",
    datasetRevision: oldPlan.datasetRevision, harnessCommit: oldPlan.harnessCommit, preamble: oldPlan.preamble, settings: oldPlan.settings,
    variants: { baseline: { projectRoot: previous, source: oldSources }, optimized: { projectRoot: optimized, source: sources(optimized), productSource: sources(root) } },
    cases: tasks.map((task, index) => ({ ...task, variants: index % 2 ? ["optimized", "baseline"] : ["baseline", "optimized"], requestLimit: 24 })),
    executionScripts: executionScripts(), nodeVersion: process.version,
    bothUseTaskPruning: true, paidRequestsAtPreparation: 0 };
  plan.planHash = sha(JSON.stringify(plan)); write(planFile, plan);
  console.log(JSON.stringify({ prepared: true, paidRequests: 0, priorRequests: spent, plannedMaximum: 96, plan: planFile }));
} else if (args.includes("--run")) {
  const plan = read(planFile), { planHash, ...body } = plan;
  if (sha(JSON.stringify(body)) !== planHash) throw Error("Frozen optimization plan differs");
  if (JSON.stringify(priorLedgers()) !== JSON.stringify(plan.priorRuns)) throw Error("Cross-run request ledger changed since preparation");
  if (JSON.stringify(executionScripts()) !== JSON.stringify(plan.executionScripts) || process.version !== plan.nodeVersion) throw Error("Frozen executor scripts or Node version differ");
  for (const variant of Object.values(plan.variants)) if (JSON.stringify(sources(variant.projectRoot)) !== JSON.stringify(variant.source)) throw Error("Frozen variant source differs");
  const credentials = arg("--credentials-project");
  if (!credentials || !path.isAbsolute(credentials)) throw Error("Explicit authorized credentials project required");
  fs.mkdirSync(runRoot, { recursive: false }); write(path.join(runRoot, "plan.json"), plan);
  const provider = loadSWEProvider(credentials), meter = new SWEModelMeter({ directory: path.join(runRoot, "meter"), limit: Math.min(plan.maximumNewRequests, plan.remaining), provider });
  const { prepareSWEWorkspace } = await import(pathToFileURL(path.join(previous, "scripts/swe-images.mjs")).href);
  const outcomes = [];
  let stopReason;
  const usageFor = key => {
    const ledger = fs.existsSync(meter.ledger) ? readLedger(fs.readFileSync(meter.ledger, "utf8")) : { requests: [], issues: [] };
    if (ledger.issues.length) throw Error("Invalid supplemental ledger");
    const rows = key ? ledger.requests.filter(row => row.caseKey === key) : [];
    return { ...providerUsage(rows, provider.pricing), requests: rows.length };
  };
  async function grade(task, patch, output, variant) {
    return new Promise(resolve => {
      const log = fs.openSync(output + ".log", "w");
      const child = spawn(path.join(previousBase, ".venv/Scripts/python.exe"), ["-X", "utf8", path.join(previous, "scripts/swe-official-eval.py"), "--instance", task.instance_id, "--patch", patch, "--arm", variant, "--run-id", runId, "--timeout", "600", "--output", output], { cwd: previous, windowsHide: true, stdio: ["ignore", log, log] });
      const timer = setTimeout(() => child.kill("SIGKILL"), 900000);
      child.once("error", () => { clearTimeout(timer); fs.closeSync(log); resolve({ evaluationStatus: "grader_launch_error", resolved: false }); });
      child.once("exit", () => { clearTimeout(timer); fs.closeSync(log); resolve(fs.existsSync(output) ? read(output) : { evaluationStatus: "grader_process_error", resolved: false }); });
    });
  }
  await meter.listen();
  try {
    for (const [index, task] of plan.cases.entries()) {
      const pair = { instanceId: task.instance_id, variants: {} }; outcomes.push(pair);
      write(path.join(runRoot, "outcomes.json"), outcomes);
      for (const variant of task.variants) {
        if (stopReason || meter.halted) {
          pair.variants[variant] = { status: "not_started", reason: stopReason ?? "provider_forwarding_halted", provider: usageFor(), official: { evaluationStatus: "not_started", resolved: false }, cleanup: { notStarted: true } };
          write(path.join(runRoot, "outcomes.json"), outcomes); continue;
        }
        const caseRoot = path.join(runRoot, task.instance_id, variant), workspace = path.join(caseRoot, "workspace");
        fs.mkdirSync(caseRoot, { recursive: true });
        let allocation, application, step = "environment";
        try {
          if (meter.halted) throw Error("Provider forwarding halted");
          const environment = await prepareSWEWorkspace({ task, workspace, cacheRoot: path.join(previousBase, "images") });
          allocation = meter.register(index + "-" + variant, { limit: 24, phase: "supplemental-optimization", instanceId: task.instance_id, arm: variant });
          console.log(JSON.stringify({ event: "started", instance: task.instance_id, variant, totalAuthorizedUsed: plan.priorRequests + meter.summary().requests }));
          step = "application";
          // Both variants keep current task pruning enabled; arm='pruned' only
          // selects that existing runner option, it is not the experiment label.
          const app = application = await runSWEApp({ projectRoot: plan.variants[variant].projectRoot, caseRoot, workspace, arm: "pruned", shellImage: environment.shellImage, proxyUrl: allocation.baseUrl, modelId: provider.modelId, modelCost: provider.pricing, nodeExecutable: process.execPath, maxModelCalls: 24, maxOutputTokens: 2048, maxToolCalls: 100, timeoutMs: 360000, prompt: plan.preamble + task.problem_statement });
          await meter.settle(allocation.key); allocation.close();
          step = "official_grading";
          const official = await grade(task, path.join(caseRoot, "candidate.patch"), path.join(caseRoot, "official-grade.json"), variant);
          pair.variants[variant] = { status: app.status, official, cleanup: app.cleanup, patchBytes: app.patchBytes, appSelfReportedPassed: app.appSelfReportedPassed, caseRoot };
        } catch (error) {
          pair.variants[variant] = { status: "infrastructure_error", failedStage: step, errorType: error?.name ?? "Error", official: { evaluationStatus: "infrastructure_error", resolved: false },
            cleanup: application?.cleanup ?? { confirmed: false, notStartedOrUnconfirmed: true }, caseRoot };
        } finally {
          if (allocation) { await meter.settle(allocation.key); allocation.close(); }
          pair.variants[variant].provider = usageFor(allocation?.key);
          if (application && application.cleanup?.confirmed !== true || allocation && !application) stopReason = "application_cleanup_unconfirmed";
          write(path.join(runRoot, "outcomes.json"), outcomes);
        }
        console.log(JSON.stringify({ event: "finished", instance: task.instance_id, variant, resolved: pair.variants[variant].official.resolved, requests: pair.variants[variant].provider.requests }));
      }
    }
    const ledger = readLedger(fs.readFileSync(meter.ledger, "utf8"));
    if (ledger.issues.length || ledger.requests.some(row => row.status === "unsettled")) throw Error("Unsettled supplemental ledger");
    write(path.join(runRoot, "finish.json"), { finishedAt: new Date().toISOString(), state: stopReason || meter.halted ? "stopped_with_remaining_arms_recorded" : "finished_all_selected", stopReason, priorRequests: plan.priorRequests, totalRequests: plan.priorRequests + ledger.reservationEvents, provider: providerUsage(ledger.requests, provider.pricing), pricing: provider.pricing, outcomes });
  } finally { await meter.close(); }
} else throw Error("Use --prepare for a zero-paid-request frozen plan, then --run for authorized inference");
