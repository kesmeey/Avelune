import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const REQUEST_TERMINAL = new Set(["completed", "failed", "cancelled"]);
const JOB_ACTIVE = new Set(["queued", "starting", "running"]);
const RUN_ACTIVE = new Set(["preparing", "queued", "running", "waiting_input", "stopping"]);
const BACKGROUND_ACTIVE = new Set(["queued", "running"]);
const hash = value => createHash("sha256").update(value).digest("hex");
const decode = value => {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return null; }
};
const countBy = (rows, key) => Object.fromEntries([...new Set(rows.map(row => row[key]))].map(value => [value, rows.filter(row => row[key] === value).length]));
const numeric = value => typeof value === "number" && Number.isFinite(value) ? value : 0;
function within(root, target) {
  const relative = path.relative(root, target);
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}
function checkAbsolute(value, name) {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw Error(name + " must be an absolute path");
  return path.resolve(value);
}
function checkOptions(options) {
  const projectRoot = checkAbsolute(options.projectRoot, "projectRoot");
  const caseRoot = checkAbsolute(options.caseRoot, "caseRoot");
  const workspace = checkAbsolute(options.workspace, "workspace");
  if (caseRoot === projectRoot || workspace === projectRoot || workspace === caseRoot) throw Error("Use a separate case directory and repository workspace");
  if (!fs.statSync(workspace).isDirectory()) throw Error("SWE workspace must already exist");
  if (!["pruned", "full"].includes(options.arm)) throw Error("arm must be pruned or full");
  if (typeof options.prompt !== "string" || !options.prompt.trim()) throw Error("A task prompt is required");
  if (typeof options.modelId !== "string" || !options.modelId.trim()) throw Error("modelId is required");
  if (typeof options.shellImage !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,200}$/.test(options.shellImage)) throw Error("A prepared SWE shell image is required");
  const proxy = new URL(options.proxyUrl);
  if (proxy.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(proxy.hostname) || proxy.username || proxy.password || proxy.search || proxy.hash) throw Error("proxyUrl must be a local metered HTTP endpoint without credentials");
  for (const [name, fallback] of [["maxModelCalls", 12], ["maxOutputTokens", 2048], ["timeoutMs", 300000]]) {
    const value = options[name] ?? fallback;
    if (!Number.isInteger(value) || value < 1) throw Error(name + " must be a positive integer");
  }
  return { ...options, projectRoot, caseRoot, workspace, proxyUrl: proxy.href.replace(/\/$/, ""), maxModelCalls: options.maxModelCalls ?? 12, maxOutputTokens: options.maxOutputTokens ?? 2048, timeoutMs: options.timeoutMs ?? 300000 };
}

async function availablePort() {
  const server = createServer();
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    return server.address().port;
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

/** No application or Docker process starts here. No existing configuration is copied. */
export async function prepareSWEAppFixture(rawOptions) {
  const options = checkOptions(rawOptions);
  const appRoot = path.join(options.caseRoot, "app");
  if (fs.existsSync(appRoot) && fs.readdirSync(appRoot).length) throw Error("Refusing to reuse an existing SWE application fixture");
  fs.mkdirSync(appRoot, { recursive: true });
  for (const name of ["src", "runtime", "workspace/.pi/extensions"]) fs.cpSync(path.join(options.projectRoot, name), path.join(appRoot, name), { recursive: true });
  fs.mkdirSync(path.join(appRoot, "app"), { recursive: true });
  fs.copyFileSync(path.join(options.projectRoot, "app/runtime.mjs"), path.join(appRoot, "app/runtime.mjs"));
  fs.symlinkSync(path.join(options.projectRoot, "node_modules"), path.join(appRoot, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  writeJson(path.join(appRoot, "package.json"), { name: "swe-bench-app-fixture", private: true, type: "module" });
  fs.mkdirSync(path.join(appRoot, "public"));
  fs.writeFileSync(path.join(appRoot, "public/index.html"), "<!doctype html><title>SWE benchmark fixture</title>\n");
  const port = await availablePort();
  const token = "swe_gui_" + randomBytes(24).toString("base64url");
  const config = {
    agent: { userId: "swe-benchmark-owner", workspace: options.workspace, timeoutMs: options.timeoutMs, maxConcurrent: 2, maxModelCalls: options.maxModelCalls, maxOutputTokens: options.maxOutputTokens, maxToolCalls: options.maxToolCalls ?? 100, ...(options.maxTokens ? { maxTokens: options.maxTokens } : {}) },
    gui: { host: "127.0.0.1", port, token },
    pi: {
      command: options.nodeExecutable ?? process.execPath,
      args: [path.join(appRoot, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"), "--approve"],
      thinking: "off", transport: "rpc", persistent: true,
      models: { benchmark: "sweproxy/" + options.modelId }, defaultModel: "benchmark",
      providers: [{ id: "sweproxy", api: "openai-completions", authentication: "none", baseUrl: options.proxyUrl, allowLocal: true, models: [{ id: options.modelId, contextWindow: options.contextWindow ?? 128000, maxTokens: options.maxOutputTokens, ...(options.modelCost ? { cost: options.modelCost } : {}) }] }],
    },
    sandbox: { backend: "docker", image: options.shellImage, network: "none", memory: options.shellMemory ?? "2g", cpus: options.shellCpus ?? 2 },
    delegations: { worker: "pi", mode: "direct", pollIntervalMs: 250, timeoutMs: options.timeoutMs, maxTimeoutMs: options.timeoutMs, reviewTimeoutMs: options.timeoutMs, maxConcurrent: 1 },
  };
  writeJson(path.join(appRoot, "config.json"), config);
  const sourceHashes = {};
  const walk = (directory, relative = "") => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name), name = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) walk(file, name);
      else if (entry.isFile()) sourceHashes[name] = hash(fs.readFileSync(file));
    }
  };
  for (const name of ["src", "runtime", "workspace/.pi/extensions"]) walk(path.join(appRoot, name), name);
  sourceHashes["app/runtime.mjs"] = hash(fs.readFileSync(path.join(appRoot, "app/runtime.mjs")));
  writeJson(path.join(options.caseRoot, "app-source-manifest.json"), { capturedAt: new Date().toISOString(), sourceHashes });
  return { ...options, appRoot, port, token, databasePath: path.join(appRoot, "data/personal-agent.sqlite"), sourceHashes };
}

/** Authoritative application HTTP accounting, across every run and auxiliary role. */
export function collectSWEAppMetrics(databasePath) {
  if (!fs.existsSync(databasePath)) return { available: false, modelRequests: [], runs: [], jobs: [], backgroundJobs: [], selections: [], toolAttempts: [], runtimeInstances: [], sandboxInstances: [] };
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=1500");
    const has = table => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    const rows = (table, query) => has(table) ? db.prepare(query).all() : [];
    const runs = rows("runs", "SELECT id,kind,status,parent_run_id,request_id,payload,created_at,updated_at FROM runs").map(row => {
      const payload = decode(row.payload) ?? {};
      return { id: row.id, kind: row.kind, role: payload.identity?.role ?? row.kind, status: row.status, parentRunId: row.parent_run_id, requestId: row.request_id, createdAt: row.created_at, updatedAt: row.updated_at };
    });
    const runMap = new Map(runs.map(row => [row.id, row]));
    const modelRequests = rows("model_http_requests", "SELECT id,run_id,provider,model,status,usage,cost,started_at,finished_at,error FROM model_http_requests ORDER BY started_at,id").map(row => ({
      id: row.id, runId: row.run_id, role: runMap.get(row.run_id)?.role ?? "unknown", kind: runMap.get(row.run_id)?.kind ?? "unknown", provider: row.provider, model: row.model, status: row.status, usage: decode(row.usage), cost: row.cost, startedAt: row.started_at, finishedAt: row.finished_at, durationMs: row.finished_at ? Date.parse(row.finished_at) - Date.parse(row.started_at) : null,
      ...(row.error ? { accountingError: row.status === "unknown" ? "unknown_transport_outcome" : "recorded_application_error" } : {}),
    }));
    const totals = records => ({ requests: records.length, byStatus: countBy(records, "status"), missingUsageRequests: records.filter(r => !r.usage || typeof r.usage.input !== "number" || typeof r.usage.output !== "number").length, tokenAccountingComplete: records.every(r => r.usage && typeof r.usage.input === "number" && typeof r.usage.output === "number"), inputTokens: records.reduce((n, r) => n + numeric(r.usage?.input), 0), outputTokens: records.reduce((n, r) => n + numeric(r.usage?.output), 0), cacheReadTokens: records.reduce((n, r) => n + numeric(r.usage?.cacheRead), 0), cacheWriteTokens: records.reduce((n, r) => n + numeric(r.usage?.cacheWrite), 0), configuredCost: records.reduce((n, r) => n + numeric(r.cost), 0) });
    const selections = rows("run_events", "SELECT run_id,payload,created_at FROM run_events WHERE type='model_tools_selected' ORDER BY sequence").map(row => ({ runId: row.run_id, role: runMap.get(row.run_id)?.role ?? "unknown", at: row.created_at, ...decode(row.payload) }));
    const toolAttempts = rows("tool_attempts", "SELECT run_id,name,status,delivery,executed,error_code,duration_ms FROM tool_attempts ORDER BY created_at").map(row => ({ runId: row.run_id, role: runMap.get(row.run_id)?.role ?? "unknown", name: row.name, status: row.status, delivery: row.delivery, executed: !!row.executed, errorCode: row.error_code, durationMs: row.duration_ms }));
    const toolInvocations = rows("tool_invocations", "SELECT run_id,name,status,started_at,finished_at FROM tool_invocations ORDER BY started_at").map(row => ({ runId: row.run_id, role: runMap.get(row.run_id)?.role ?? "unknown", name: row.name, status: row.status, startedAt: row.started_at, finishedAt: row.finished_at }));
    const jobs = rows("delegations", "SELECT payload FROM delegations ORDER BY rowid").map(row => {
      const value = decode(row.payload) ?? {};
      return { id: value.id, requestId: value.requestId, status: value.status, notifiedAt: value.notifiedAt, finishedAt: value.finishedAt, cleanupPending: value.cleanupPending, cleanupError: !!value.cleanupError, deliveryHold: value.deliveryHold };
    });
    const reviews = rows("reviews", "SELECT id,payload FROM reviews ORDER BY rowid").map(row => {
      const value = decode(row.payload) ?? {};
      return { id: row.id, verdict: value.verdict, reviewedAt: value.reviewedAt, checks: value.checks, error: !!value.error };
    });
    const backgroundJobs = rows("background_jobs", "SELECT id,kind,status,attempts,created_at,updated_at FROM background_jobs ORDER BY created_at");
    const runtimeInstances = rows("runtime_instances", "SELECT id,run_id,status,backend,resources FROM runtime_instances ORDER BY created_at").map(row => ({ id: row.id, runId: row.run_id, status: row.status, backend: row.backend, resources: decode(row.resources) }));
    const sandboxInstances = rows("sandbox_instances", "SELECT id,run_id,status,payload FROM sandbox_instances ORDER BY created_at").map(row => ({ id: row.id, runId: row.run_id, status: row.status, metadata: decode(row.payload) }));
    return { available: true, modelRequests, totals: totals(modelRequests), byRole: Object.fromEntries([...new Set(modelRequests.map(row => row.role))].map(role => [role, totals(modelRequests.filter(row => row.role === role))])), runs, jobs, reviews, backgroundJobs, selections, toolAttempts, toolInvocations, runtimeInstances, sandboxInstances };
  } finally { db.close(); }
}

export function settledSWEApplication(request, jobs, metrics) {
  if (!request || !REQUEST_TERMINAL.has(request.status)) return false;
  if (jobs.some(job => JOB_ACTIVE.has(job.status) || (job.status === "completed" && (!job.notifiedAt || job.reviewStatus === "pending")))) return false;
  if (metrics.runs.some(run => RUN_ACTIVE.has(run.status))) return false;
  if (metrics.modelRequests.some(row => row.status === "running")) return false;
  if (metrics.backgroundJobs.some(job => BACKGROUND_ACTIVE.has(job.status))) return false;
  return true;
}

async function command(executable, args, { cwd, timeoutMs = 30000, maxBytes = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    const output = [], errors = []; let bytes = 0, exceeded = false;
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    const receive = target => chunk => { bytes += chunk.length; if (bytes > maxBytes) { exceeded = true; child.kill("SIGKILL"); } else target.push(chunk); };
    child.stdout.on("data", receive(output)); child.stderr.on("data", receive(errors));
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout: Buffer.concat(output).toString("utf8"), stderr: Buffer.concat(errors).toString("utf8"), exceeded }); });
  });
}

/** Reads tracked and untracked changes without modifying the task's git index. */
export async function collectSWEPatch(workspace) {
  const tracked = await command("git", ["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--binary", "HEAD", "--"], { cwd: workspace });
  if (tracked.code !== 0 || tracked.exceeded) throw Error("Could not capture the tracked SWE patch");
  const files = await command("git", ["ls-files", "--others", "--exclude-standard", "-z"], { cwd: workspace });
  if (files.code !== 0 || files.exceeded) throw Error("Could not enumerate the SWE patch files");
  let patch = tracked.stdout;
  const untracked = files.stdout.split("\0").filter(Boolean);
  if (untracked.length > 100) throw Error("SWE patch adds more than 100 files");
  for (const name of untracked) {
    const full = path.resolve(workspace, name);
    if (!within(workspace, full) || !fs.lstatSync(full).isFile()) throw Error("Unsupported or out-of-scope untracked SWE file");
    const added = await command("git", ["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-index", "--binary", "--", "/dev/null", name], { cwd: workspace });
    if (![0, 1].includes(added.code) || added.exceeded) throw Error("Could not capture an added SWE file");
    patch += added.stdout;
    if (Buffer.byteLength(patch) > 16 * 1024 * 1024) throw Error("SWE patch exceeded the capture limit");
  }
  return { patch, patchSha256: hash(patch), patchBytes: Buffer.byteLength(patch), untrackedFiles: untracked };
}

function inspectMountOwnsWorkspace(mount, expected) {
  const source = String(mount.Source ?? "").replaceAll("\\", "/").toLowerCase().replace(/\/$/, "");
  const target = path.resolve(expected).replaceAll("\\", "/").toLowerCase().replace(/\/$/, "");
  const desktop = target.replace(/^([a-z]):\//, "/run/desktop/mnt/host/$1/");
  const legacy = target.replace(/^([a-z]):\//, "/host_mnt/$1/");
  return mount.Destination === "/project" && [target, desktop, legacy].includes(source);
}

/** Fallback cleanup is limited to IDs recorded in this fixture and verified ownership. */
async function confirmFixtureCleanup(fixture, metrics) {
  const expectedLabel = hash(fixture.appRoot.toLowerCase()).slice(0, 12), checks = [];
  const remove = async (name, kind, authorize) => {
    if (typeof name !== "string" || !/^pa-[a-zA-Z0-9-]+$/.test(name)) { checks.push({ name, kind, confirmed: false, reason: "invalid_owned_resource_name" }); return; }
    const inspected = await command("docker", kind === "network" ? ["network", "inspect", name] : ["inspect", name], { timeoutMs: 10000 });
    if (inspected.code !== 0) {
      const absent = /No such (?:object|container|network)|not found/i.test(inspected.stderr);
      checks.push({ name, kind, confirmed: absent, absent }); return;
    }
    let value; try { value = JSON.parse(inspected.stdout)[0]; } catch { checks.push({ name, kind, confirmed: false, reason: "invalid_inspect_receipt" }); return; }
    if (!authorize(value)) { checks.push({ name, kind, confirmed: false, reason: "ownership_not_confirmed" }); return; }
    const removed = await command("docker", kind === "network" ? ["network", "rm", name] : ["rm", "-f", name], { timeoutMs: 15000 });
    checks.push({ name, kind, confirmed: removed.code === 0, forced: true });
  };
  try {
    for (const instance of metrics.runtimeInstances ?? []) {
      const authorize = value => (value.Config?.Labels ?? value.Labels)?.["pa.project"] === expectedLabel;
      for (const name of [instance.resources?.container, instance.resources?.proxy]) if (name) await remove(name, "container", authorize);
      if (instance.resources?.network) await remove(instance.resources.network, "network", authorize);
    }
    for (const instance of metrics.sandboxInstances ?? []) {
      const project = instance.metadata?.project;
      if (!project || (!within(fixture.workspace, path.resolve(project)) && !within(fixture.caseRoot, path.resolve(project)))) { checks.push({ name: instance.id, kind: "container", confirmed: false, reason: "unowned_sandbox_project" }); continue; }
      await remove(instance.id, "container", value => value.Config?.Image === fixture.shellImage && value.Mounts?.some(mount => inspectMountOwnsWorkspace(mount, project)));
    }
  } catch {
    checks.push({ confirmed: false, reason: "docker_cleanup_verification_unavailable" });
  }
  return { confirmed: checks.every(row => row.confirmed), checks };
}

/** Runs the real PA -> worker -> reviewer application; external SWE grading is separate. */
export async function runSWEApp(rawOptions) {
  const options = checkOptions(rawOptions), startedAt = new Date().toISOString(), started = performance.now();
  const outcome = { arm: options.arm, startedAt, status: "preparing", officialGrade: "not_run_by_app_runner", request: null, jobs: [], metrics: null, patch: "", cleanup: null };
  if (options.signal?.aborted) return { ...outcome, status: "cancelled", reason: "aborted_before_launch", elapsedMs: 0 };
  const fixture = await prepareSWEAppFixture(options);
  const resultFile = path.join(fixture.caseRoot, "app-result.json");
  const logFile = path.join(fixture.caseRoot, "app-process.log"), logFd = fs.openSync(logFile, "wx");
  const env = { ...process.env, SWE_BENCH_ENV: "1", SWE_BENCH_DISABLE_TASK_PRUNING: options.arm === "full" ? "1" : "0" };
  // The parent application owns provider credentials; this fixture talks only to a local proxy.
  delete env.PA_PORT;
  const child = spawn(fixture.nodeExecutable ?? process.execPath, [path.join(fixture.appRoot, "src/main.ts")], { cwd: fixture.appRoot, env, windowsHide: true, shell: false, stdio: ["ignore", logFd, logFd] });
  let spawnError;
  child.once("error", error => { spawnError = error; });
  const closed = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
  const request = async (route, body, timeoutMs = 10000) => {
    const response = await fetch(`http://127.0.0.1:${fixture.port}${route}`, { method: body === undefined ? "GET" : "POST", headers: { "x-token": fixture.token, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    const value = await response.json();
    if (!response.ok) throw Error("APPLICATION_HTTP_" + response.status);
    return value;
  };
  let requestId, stableSince, previousSignature;
  try {
    const startupDeadline = Math.min(Date.now() + (options.startupTimeoutMs ?? 60000), Date.parse(startedAt) + options.timeoutMs);
    let ready = false;
    while (Date.now() < startupDeadline) {
      options.signal?.throwIfAborted();
      if (spawnError || child.exitCode !== null) throw Error("APPLICATION_STARTUP_FAILED");
      try { await request("/api/status", undefined, 1000); ready = true; break; } catch { await delay(100); }
    }
    if (!ready) throw Error("APPLICATION_STARTUP_TIMEOUT");
    const conversation = (await request("/api/conversations", { title: "SWE-bench task", mode: "coding", projectPath: fixture.workspace })).conversation;
    const accepted = await request("/api/requests", { text: options.prompt, conversationId: conversation.id, idempotencyKey: "swe-case-one" });
    requestId = accepted.request.id;
    outcome.status = "running";
    outcome.requestId = requestId;
    while (performance.now() - started < options.timeoutMs) {
      options.signal?.throwIfAborted();
      if (spawnError || child.exitCode !== null) throw Error("APPLICATION_EXITED_DURING_TASK");
      outcome.request = (await request("/api/requests/" + encodeURIComponent(requestId))).request;
      outcome.jobs = (await request("/api/delegations")).jobs.filter(job => job.requestId === requestId);
      const measured = collectSWEAppMetrics(fixture.databasePath);
      const signature = JSON.stringify({ request: outcome.request?.status, jobs: outcome.jobs.map(job => [job.id, job.status, job.reviewStatus, job.notifiedAt, job.cleanupPending]), models: measured.modelRequests.map(row => [row.id, row.status]), background: measured.backgroundJobs.map(row => [row.id, row.status, row.attempts]), runs: measured.runs.map(row => [row.id, row.status]) });
      if (settledSWEApplication(outcome.request, outcome.jobs, measured)) {
        if (signature !== previousSignature) stableSince = performance.now();
        if (stableSince !== undefined && performance.now() - stableSince >= (options.settleMs ?? 2000)) {
          outcome.status = "settled";
          break;
        }
      } else stableSince = undefined;
      previousSignature = signature;
      await delay(options.pollIntervalMs ?? 250);
    }
    if (outcome.status !== "settled") { outcome.status = "timed_out"; outcome.reason = "case_wall_time_limit"; }
  } catch (error) {
    outcome.status = options.signal?.aborted ? "cancelled" : "application_error";
    outcome.reason = /^APPLICATION_[A-Z0-9_]+$/.test(error?.message ?? "") ? error.message : options.signal?.aborted ? "external_abort" : "application_execution_failed";
  } finally {
    outcome.stopStartedAt = new Date().toISOString();
    if (child.exitCode === null && !spawnError) {
      try { await request("/api/shutdown", {}, 5000); } catch { child.kill("SIGTERM"); }
      const receipt = await Promise.race([closed, delay(options.shutdownTimeoutMs ?? 20000, undefined, { ref: false }).then(() => null)]);
      if (!receipt && child.exitCode === null) { child.kill("SIGKILL"); await Promise.race([closed, delay(5000, undefined, { ref: false })]); }
    } else await closed;
    fs.closeSync(logFd);
    outcome.appExitCode = child.exitCode;
    outcome.appRoot = fixture.appRoot;
    outcome.databasePath = fixture.databasePath;
    outcome.logFile = logFile;
    try { outcome.metrics = collectSWEAppMetrics(fixture.databasePath); } catch { outcome.metrics = { available: false, reason: "final_metrics_unavailable" }; }
    try {
      const captured = await collectSWEPatch(fixture.workspace);
      Object.assign(outcome, captured);
      fs.writeFileSync(path.join(fixture.caseRoot, "candidate.patch"), captured.patch);
    } catch { outcome.patchCaptureError = "patch_capture_failed"; }
    outcome.cleanup = await confirmFixtureCleanup(fixture, outcome.metrics);
    outcome.appSelfReportedPassed = outcome.jobs.length > 0 && outcome.jobs.every(job => job.status === "completed" && job.reviewStatus === "passed");
    outcome.finishedAt = new Date().toISOString();
    outcome.elapsedMs = performance.now() - started;
    writeJson(resultFile, outcome);
  }
  return outcome;
}
