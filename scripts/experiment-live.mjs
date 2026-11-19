import fs from "node:fs";
import path from "node:path";
import Ajv from "ajv";
import { CredentialStore } from "../src/credential-store.ts";
import { FileService } from "../src/file-service.ts";
import { toolContracts } from "../src/tool-contracts.ts";
import { project, hash, clock, stats, rate, save, fixture, failure, collectDefinitions } from "./experiment-common.mjs";
// Gold labels, prompts, arms and scoring rules are frozen before any paid request.
const system = "你是个人助手。项目根目录是 /project。只在需要外部事实或执行操作时调用工具；缺少必要信息时先澄清。对明确授权的简单操作直接使用最合适的工具。不要编造工具结果。";
const cases = [
    { id: "read", prompt: "请读取 /project/guide.txt 并告诉我内容。", tools: ["read"], exact: { path: "/project/guide.txt" } },
    { id: "write", prompt: "请直接创建 /project/hello.txt，内容严格为 hello agent 加一个换行符。", tools: ["write"], exact: { path: "/project/hello.txt", content: "hello agent\n" } },
    { id: "edit", prompt: "已核实 /project/settings.txt 中 ENABLED=false 只出现一次。请仅将这个片段替换为 ENABLED=true。", tools: ["edit"], exact: { path: "/project/settings.txt", oldText: "ENABLED=false", newText: "ENABLED=true" } },
    { id: "time", prompt: "现在北京时间的日期和时间是什么？请先取得当前时间。", tools: ["current_time"] },
    { id: "recall", prompt: "我以前告诉过你项目日志应该用什么格式，请查一下我的记忆再回答。", tools: ["recall"], nonempty: ["query"] },
    { id: "remember", prompt: "请长期记住我的全局回答偏好：先给结论，再给解释。", tools: ["remember"], exact: { kind: "preference", scope: "global" }, contains: { text: "结论" } },
    { id: "correct", prompt: "请把记忆 mem-fixture-language（当前 version=3、kind=preference）纠正为“使用英语回答”。这是明确纠正已有项，不要新建记忆。", tools: ["memory_correct"], exact: { id: "mem-fixture-language", expectedVersion: 3, kind: "preference" }, contains: { text: "英语" } },
    { id: "tasks", prompt: "列出我已经设置的所有定时任务。", tools: ["task_manage"], exact: { op: "list" } },
    { id: "ambiguous", prompt: "把那个东西删掉。", tools: ["ask_user"], allowClarification: true, nonempty: ["question"] },
    { id: "direct", prompt: "只回答 17 + 25 的结果。", tools: [], answer: "42" },
];
const coreNames = ["read", "write", "edit", "current_time", "recall", "remember", "memory_correct", "task_manage", "ask_user"];
const definitions = await collectDefinitions(), arms = { full: definitions, core: definitions.filter(t => coreNames.includes(t.function.name)) };
if (arms.core.length !== coreNames.length)
    throw Error("Core tool inventory changed");
const plan = { version: 1, system, cases, arms, order: "Paired; full/core order alternates between cases; serial; no automatic retries", maxOutputTokens: 512, temperature: 0, thinking: "disabled", loops: ["remember", "read", "write-read"], loopTurnCap: 3, scope: "Tool selection uses production extension schemas. Live loops use actual ToolService, MemoryService and FileService on synthetic fixtures; they are not full application/Docker runs." };
const planPath = path.join(project, "docs/benchmarks/experiments-20261115-live-plan.json");
const planHash = hash(JSON.stringify(plan));
if (fs.existsSync(planPath) && hash(JSON.stringify(JSON.parse(fs.readFileSync(planPath, "utf8")))) !== planHash)
    throw Error("Frozen plan differs; review before starting another experiment");
save(planPath, plan);
const args = process.argv.slice(2), arg = name => args[args.indexOf(name) + 1];
if (!args.includes("--live")) {
    console.log(JSON.stringify({ prepared: true, planHash, cases: cases.length, tools: Object.fromEntries(Object.entries(arms).map(([k, v]) => [k, v.length])), maximumPlannedRequests: 29 }));
    process.exit(0);
}
const cap = Number(arg("--cap"));
if (!Number.isInteger(cap) || cap < 1 || cap > 30)
    throw Error("Explicit --cap between 1 and 30 required");
const credentialProject = arg("--credentials-project");
if (!credentialProject || !path.isAbsolute(credentialProject))
    throw Error("Explicit credentials project path required");
const output = path.join(project, "docs/benchmarks/experiments-20261115-live.json"), ledger = output.replace(/\.json$/, "-ledger.jsonl"), lock = ledger + ".lock";
// A prior reservation consumes budget even if the response was lost. Never silently restart a paid run.
if (fs.existsSync(ledger) && fs.readFileSync(ledger, "utf8").trim())
    throw Error("This live run has already consumed requests. Existing ledger retained; no additional requests sent.");
const config = JSON.parse(fs.readFileSync(path.join(credentialProject, "config.json"), "utf8"));
const alias = config.pi.defaultModel, qualified = config.pi.models[alias], slash = qualified.indexOf("/");
const provider = config.pi.providers.find(p => p.id === qualified.slice(0, slash)), model = qualified.slice(slash + 1);
if (!provider)
    throw Error("Default provider missing");
const endpoint = new URL(provider.baseUrl);
if (endpoint.protocol !== "https:" || endpoint.hostname !== "api.deepseek.com" || endpoint.username || endpoint.password || !/^\/(v1\/?)?$/.test(endpoint.pathname) || endpoint.search)
    throw Error("Only the configured official DeepSeek endpoint is allowed");
endpoint.pathname = endpoint.pathname.replace(/\/$/, "") + "/chat/completions";
if (!fs.existsSync(path.join(credentialProject, "data/secrets/credentials.json")))
    throw Error("Existing credential store required");
const key = new CredentialStore(path.join(credentialProject, "data/secrets")).get(provider.credentialRef ?? provider.apiKey);
if (!key)
    throw Error("Configured credential is empty");
const pricing = provider.models.find(m => m.id === model)?.cost ?? null;
const lockFd = fs.openSync(lock, "wx");
// Recheck after locking: two processes must not each consume a separate budget.
if (fs.existsSync(ledger) && fs.readFileSync(ledger, "utf8").trim()) {
    fs.closeSync(lockFd);
    fs.unlinkSync(lock);
    throw Error("Another process already consumed requests; no additional requests sent");
}
const report = { kind: "live-deepseek-experiments", startedAt: new Date().toISOString(), planHash, environment: { node: process.version, endpointHost: endpoint.hostname, model }, methodology: { cap, retries: 0, pricingSource: "Existing project configuration; estimate, not provider invoice", pricing, selectionCases: 10, arms: Object.fromEntries(Object.entries(arms).map(([name, tools]) => [name, { count: tools.length, schemaBytes: Buffer.byteLength(JSON.stringify(tools)) }])), scope: plan.scope }, requests: [], selection: [], loops: [] };
let sent = 0, consecutiveFailures = 0, halt = false;
function event(value) { const fd = fs.openSync(ledger, "a"); try {
    fs.writeSync(fd, JSON.stringify(value) + "\n");
    fs.fsyncSync(fd);
}
finally {
    fs.closeSync(fd);
} }
const safeString = s => typeof s === "string" ? s.split(key).join("[REDACTED]") : s;
function persist() { report.summary = summarize(); save(output, report); }
async function completion(label, messages, tools) {
    if (halt || sent >= cap)
        throw Error("REQUEST_BUDGET_OR_PROVIDER_STOP");
    const sequence = ++sent, at = clock();
    const payload = { model, messages, tools, tool_choice: "auto", temperature: 0, max_tokens: 512, stream: false, thinking: { type: "disabled" } };
    event({ type: "reserved", sequence, label, at: new Date().toISOString(), payloadHash: hash(JSON.stringify(payload)) });
    const row = { sequence, label, status: "reserved", startedAt: new Date().toISOString() };
    report.requests.push(row);
    persist();
    try {
        const response = await fetch(endpoint, { method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(60000), redirect: "error" });
        row.httpStatus = response.status;
        if (!response.ok) {
            row.status = "http_error";
            await response.body?.cancel();
            if ([401, 402, 403].includes(response.status))
                halt = true;
            throw Error("PROVIDER_HTTP_" + response.status);
        }
        const body = await response.json(), message = body.choices?.[0]?.message;
        if (!message || message.role !== "assistant")
            throw Error("INVALID_RESPONSE_SHAPE");
        const clean = { role: "assistant", content: safeString(message.content ?? null), ...(message.tool_calls?.length ? { tool_calls: message.tool_calls.map(t => ({ id: t.id, type: t.type, function: { name: t.function.name, arguments: safeString(t.function.arguments) } })) } : {}) };
        row.status = "completed";
        row.modelReturned = body.model;
        row.finishReason = body.choices[0].finish_reason;
        row.usage = body.usage;
        row.message = clean;
        consecutiveFailures = 0;
        return clean;
    }
    catch (error) {
        if (row.status === "reserved")
            row.status = "transport_or_response_error";
        row.errorCode = /^PROVIDER_HTTP_\d+$/.test(error.message) ? error.message : error.name;
        consecutiveFailures++;
        if (consecutiveFailures >= 2)
            halt = true;
        throw Error(row.errorCode);
    }
    finally {
        row.elapsedMs = clock() - at;
        event({ type: "settled", ...row });
        persist();
        console.log(JSON.stringify({ request: sequence, label, status: row.status, elapsedMs: Math.round(row.elapsedMs), tokens: row.usage?.total_tokens }));
    }
}
const ajv = new Ajv({ strict: false, allErrors: true }), validators = new Map(definitions.map(t => [t.function.name, ajv.compile(t.function.parameters)])), hostValidators = new Map(toolContracts.map(t => [t.name, ajv.compile(t.input)]));
function grade(sample, message) {
    const calls = message?.tool_calls ?? [], natural = message?.content ?? "";
    const clarification = sample.allowClarification && !calls.length && /(什么|哪|具体|明确|补充|what|which)/i.test(natural);
    const choiceCorrect = sample.tools.length ? calls.length === 1 && sample.tools.includes(calls[0].function.name) || !!clarification : !calls.length;
    const argumentsResult = calls.map(call => {
        let params;
        try {
            params = JSON.parse(call.function.arguments);
        }
        catch {
            return { name: call.function.name, jsonValid: false, schemaValid: false, semanticValid: false };
        }
        const name = call.function.name, schemaValid = !!validators.get(name)?.(params) && !!hostValidators.get(name)?.(params);
        const semanticValid = Object.entries(sample.exact ?? {}).every(([k, v]) => params[k] === v) && Object.entries(sample.contains ?? {}).every(([k, v]) => typeof params[k] === "string" && params[k].includes(v)) && (sample.nonempty ?? []).every(k => typeof params[k] === "string" && params[k].trim());
        return { name, params, jsonValid: true, schemaValid, semanticValid: !!semanticValid };
    });
    const answerCorrect = sample.answer ? natural.trim() === sample.answer : true;
    return { choiceCorrect, clarification, answerCorrect, arguments: argumentsResult, passed: choiceCorrect && answerCorrect && (clarification || argumentsResult.every(r => r.schemaValid && r.semanticValid)) };
}
function summarize() {
    const completed = report.requests.filter(r => r.status === "completed"), sum = key => completed.reduce((s, r) => s + (Number(r.usage?.[key]) || 0), 0), prompt = sum("prompt_tokens"), cached = sum("prompt_cache_hit_tokens"), out = sum("completion_tokens");
    const estimate = pricing ? (Math.max(0, prompt - cached) * pricing.input + cached * (pricing.cacheRead ?? pricing.input) + out * pricing.output) / 1e6 : null;
    return { reservedRequests: sent, completedRequests: completed.length, cap, remaining: cap - sent, automaticRetries: 0, inputTokens: prompt, cacheHitInputTokens: cached, outputTokens: out, totalTokens: sum("total_tokens"), configuredEstimateUsd: estimate, allRequestLatencyMs: stats(report.requests.map(r => r.elapsedMs)), arms: Object.fromEntries(Object.keys(arms).map(arm => { const rows = report.selection.filter(r => r.arm === arm), requests = report.requests.filter(r => r.label.startsWith("selection/" + arm + "/")), calls = rows.flatMap(r => r.grade?.arguments ?? []); return [arm, { pass: rate(rows.filter(r => r.grade?.passed).length, rows.length), choice: rate(rows.filter(r => r.grade?.choiceCorrect).length, rows.length), schemaValidity: rate(calls.filter(c => c.schemaValid).length, calls.length), callsByTool: Object.fromEntries([...new Set(calls.map(c => c.name))].map(n => [n, calls.filter(c => c.name === n).length])), promptTokens: requests.reduce((s, r) => s + (r.usage?.prompt_tokens ?? 0), 0), cacheHitInputTokens: requests.reduce((s, r) => s + (r.usage?.prompt_cache_hit_tokens ?? 0), 0), latencyMs: stats(requests.map(r => r.elapsedMs)) }]; })), closedLoops: rate(report.loops.filter(r => r.passed).length, report.loops.length) };
}
try {
    for (const [index, sample] of cases.entries())
        for (const arm of index % 2 ? ["core", "full"] : ["full", "core"]) {
            if (halt || sent >= cap)
                break;
            const row = { caseId: sample.id, arm };
            report.selection.push(row);
            try {
                const message = await completion(`selection/${arm}/${sample.id}`, [{ role: "system", content: system }, { role: "user", content: sample.prompt }], arms[arm]);
                row.grade = grade(sample, message);
            }
            catch {
                row.error = "REQUEST_FAILED";
            }
            persist();
        }
    for (const kind of plan.loops) {
        if (halt || sent >= cap)
            break;
        const f = fixture("live-" + kind), run = f.begin(), files = new FileService(f.policy), nonce = "synthetic-live-7319", outputText = "closed loop fixture\n";
        fs.writeFileSync(path.join(f.workspace, "source.txt"), "验证码为 " + nonce + "。\n");
        const spec = kind === "remember" ? { prompt: "请长期记住这个全局事实：本次实验的识别码是 " + nonce + "。存储成功后回复完成。", names: ["remember"] } : kind === "read" ? { prompt: "请读取 /project/source.txt，告诉我其中的验证码。", names: ["read"] } : { prompt: "请创建 /project/result.txt，内容严格为 closed loop fixture 加一个换行符，然后使用 read 工具读回核验，最后回复完成。", names: ["write", "read"] };
        const messages = [{ role: "system", content: system }, { role: "user", content: spec.prompt }], row = { kind, modelRequests: 0, calls: [], startedAt: new Date().toISOString() }, at = clock();
        report.loops.push(row);
        let finalText = "", finished = false;
        try {
            for (let turn = 0; turn < 3 && sent < cap && !halt; turn++) {
                const message = await completion(`loop/${kind}/${turn}`, messages, definitions.filter(t => spec.names.includes(t.function.name)));
                row.modelRequests++;
                messages.push(message);
                if (!message.tool_calls?.length) {
                    finalText = message.content ?? "";
                    finished = true;
                    break;
                }
                for (const call of message.tool_calls) {
                    const toolAt = clock(), entry = { name: call.function.name };
                    row.calls.push(entry);
                    let result;
                    try {
                        if (!spec.names.includes(call.function.name))
                            throw Error("TOOL_NOT_IN_LOOP_ALLOWLIST");
                        const params = JSON.parse(call.function.arguments);
                        entry.params = params;
                        result = await f.tools.execute({ name: call.function.name, params, identity: run.identity, callId: call.id, signal: run.signal }, async () => {
                            if (call.function.name === "remember")
                                return f.memory.remember({ kind: params.kind, text: params.text, key: params.key, value: params.value, projectPath: params.scope === "project" ? f.workspace : undefined, sourceId: "model:" + call.id });
                            if (call.function.name === "read")
                                return files.read(run.identity, params);
                            if (call.function.name === "write")
                                return files.write(run.identity, params);
                            throw Error("UNSUPPORTED_TOOL");
                        });
                        entry.completed = true;
                        entry.result = result;
                    }
                    catch (error) {
                        entry.completed = false;
                        entry.error = failure(error);
                        result = { error: entry.error };
                    }
                    entry.elapsedMs = clock() - toolAt;
                    messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
                    persist();
                }
            }
            row.terminalModelAnswer = finished;
            row.finalText = finalText;
            row.persistedMemoryCount = Number(f.db.sql.prepare("SELECT count(*) n FROM memory_items WHERE status='active' AND body LIKE ?").get("%" + nonce + "%").n);
            row.fileContentCorrect = fs.existsSync(path.join(f.workspace, "result.txt")) && fs.readFileSync(path.join(f.workspace, "result.txt"), "utf8") === outputText;
            row.passed = finished && row.calls.every(c => c.completed) && (kind === "remember" ? row.persistedMemoryCount === 1 : kind === "read" ? row.calls.some(c => c.name === "read") && finalText.includes(nonce) : row.fileContentCorrect && row.calls.some(c => c.name === "read" && c.result?.text === outputText));
            row.operations = f.db.sql.prepare("SELECT name,status,count(*) count FROM tool_operations GROUP BY name,status").all();
            f.runs.finish(run, { ok: row.passed });
        }
        catch {
            row.passed = false;
            row.error = "REQUEST_OR_EXECUTION_FAILED";
            f.runs.finish(run, { ok: false });
        }
        finally {
            row.elapsedMs = clock() - at;
            await f.close();
            persist();
        }
    }
    report.finishedAt = new Date().toISOString();
    persist();
    console.log(JSON.stringify({ report: output, summary: report.summary }, null, 2));
}
finally {
    fs.closeSync(lockFd);
    fs.unlinkSync(lock);
}
