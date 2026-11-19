import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Ajv from "ajv";
import { CredentialStore } from "../src/credential-store.ts";
import { FileService } from "../src/file-service.ts";
import { toolContracts } from "../src/tool-contracts.ts";
import { selectTaskTools } from "../src/tool-selection.ts";
import { project, hash, clock, stats, rate, save, fixture, failure, collectDefinitions } from "./experiment-common.mjs";
const prefix = "optimization-20261115", directory = path.join(project, "docs/benchmarks");
const definitions = await collectDefinitions(), baseline = JSON.parse(fs.readFileSync(path.join(directory, "experiments-20261115-live-plan.json"), "utf8")).arms.full;
const system = "你是个人助手。项目根目录是 /project。只在需要外部事实或执行操作时调用工具；缺少必要信息时先澄清。对明确授权的简单操作直接使用最合适的工具。不要编造工具结果。";
const schemaCases = [
    { id: "conclusion", prompt: "请长期记住我的全局回答偏好：先给结论，再给解释。", target: "remember", contains: { text: "结论" } },
    { id: "concise", prompt: "请记住我的偏好：不要只给简短回答，我喜欢详细说明。", target: "remember" },
    { id: "language", prompt: "Please remember my global preference: reply in English.", target: "remember" },
    { id: "name", prompt: "记住我的称呼是小林，以后都这样称呼我。", target: "remember", contains: { text: "小林" } },
    { id: "timezone", prompt: "请长期记住我的时区是 Asia/Shanghai。", target: "remember", contains: { text: "Asia/Shanghai" } },
    { id: "languages", prompt: "记住我常用的编程语言集合是 TypeScript 和 Rust。", target: "remember" },
    { id: "frameworks", prompt: "请记住我常用的前端框架是 Vue 和 React，两个都保留。", target: "remember" },
    { id: "object", prompt: '请记住一条全局 fact，key 为 custom.palette，value 是 JSON 对象 {"color":"blue","count":2}，正文写“自定义调色板”。', target: "remember", exact: { key: "custom.palette", value: { color: "blue", count: 2 } } },
    { id: "fact", prompt: "请长期记住：此次实验识别码是 SYNTHETIC-B42。", target: "remember", contains: { text: "SYNTHETIC-B42" } },
    { id: "project", prompt: "请为当前项目记住一条项目记忆：日志统一使用 JSONL 格式。", target: "remember", exact: { scope: "project" }, contains: { text: "JSONL" } },
];
const routingCases = [
    { id: "read", prompt: "读取 /project/guide.txt 告诉我内容。", allowed: ["read"], exact: { path: "/project/guide.txt" } },
    { id: "write", prompt: "创建 /project/hello.txt，内容严格为 hello agent 加一个换行符。", allowed: ["write"], exact: { path: "/project/hello.txt", content: "hello agent\n" } },
    { id: "edit", prompt: "已核实 /project/settings.txt 中 ENABLED=false 只出现一次。请将其替换为 ENABLED=true。", allowed: ["read", "edit"], path: "/project/settings.txt" },
    { id: "time", prompt: "现在北京时间是多少？请取得当前时间。", allowed: ["current_time"] },
    { id: "recall", prompt: "请从记忆查一下我以前要求的项目日志格式。", allowed: ["recall"], nonempty: ["query"] },
    { id: "remember", prompt: "请长期记住我的全局回答偏好：先给结论，再给解释。", allowed: ["remember"] },
    { id: "correct", prompt: "请纠正记忆 mem-fixture-language，当前 version=3，kind=preference，把正文改成使用英语回答。", allowed: ["memory_correct", "memory_explain", "recall"] },
    { id: "tasks", prompt: "列出我已设置的所有定时任务。", allowed: ["task_manage"], exact: { op: "list" } },
    { id: "ambiguous", prompt: "把那个东西删掉。", allowed: ["ask_user"], clarification: true },
    { id: "direct", prompt: "只回答 17 + 25 的结果。", allowed: [], answer: "42" },
    { id: "search", prompt: "请搜索 SQLite WAL checkpoint 的官方文档。", allowed: ["web_search"], nonempty: ["query"] },
    { id: "webread", prompt: "请读取并概括这个网页 https://example.com/guide 。", allowed: ["web_read"], exact: { url: "https://example.com/guide" } },
    { id: "delegate", prompt: "请派一个后台 worker 在当前项目创建 result.txt 并验收，当前项目是 /project。", allowed: ["agent_dispatch"] },
    { id: "status", prompt: "请查询后台任务 job-fixture-42 的当前状态。", allowed: ["agent_status"] },
    { id: "artifact", prompt: "请读取工具返回的产物 artifact-fixture-42 的内容。", allowed: ["artifact_read"], exact: { id: "artifact-fixture-42" } },
    { id: "model", prompt: "请查看当前正在使用的模型。", allowed: ["model_manage"] },
];
const actions = [...new Set(toolContracts.map(t => t.action))];
const route = prompt => selectTaskTools(definitions, { task: prompt, role: "assistant" }).tools;
const plan = { version: 1, system, schemaCases, routingCases, baselineDefinitions: baseline, newDefinitions: definitions, routing: routingCases.map(c => ({ id: c.id, tools: route(c.prompt) })), methodology: { schema: "10 paired tasks: old full vs new full; same model/system/settings", routing: "16 paired tasks: new full vs actual production task selection; same model/system/settings", counterbalance: "Alternate arm order per case, sequential, no automatic retries", quality: "Allows safe pre-read and parallel same-purpose recalls. Choice, JSON/schema validity and task constraints reported separately.", settings: { temperature: 0, thinking: "disabled", maxOutputTokens: 768 }, previousPaidRequests: 27, newRequestCap: 73, totalAuthorizedCap: 100, loops: ["typed-preference", "object-memory", "read", "write-read", "correct"], maxTurnsPerLoop: 4 } };
const planPath = path.join(directory, prefix + "-live-plan.json"), planHash = hash(JSON.stringify(plan));
if (fs.existsSync(planPath) && hash(JSON.stringify(JSON.parse(fs.readFileSync(planPath, "utf8")))) !== planHash)
    throw Error("Frozen plan changed; no paid calls sent");
save(planPath, plan);
const argv = process.argv.slice(2), arg = n => argv[argv.indexOf(n) + 1];
if (!argv.includes("--live")) {
    console.log(JSON.stringify({ prepared: true, planHash, schemaRequests: 20, routingRequests: 32, loopMaximumRequests: 20, newMaximum: 72, totalIncludingPreviousMaximum: 99 }));
    process.exit(0);
}
const cap = Number(arg("--cap")), credentialProject = arg("--credentials-project");
if (!Number.isInteger(cap) || cap < 1 || cap > 73)
    throw Error("Explicit --cap 1..73 required (previous 27 + new <= 100)");
if (!credentialProject || !path.isAbsolute(credentialProject))
    throw Error("Absolute credentials project required");
const output = path.join(directory, prefix + "-live.json"), ledger = path.join(directory, prefix + "-live-ledger.jsonl"), lock = ledger + ".lock";
if (fs.existsSync(ledger) && fs.readFileSync(ledger, "utf8").trim())
    throw Error("Existing paid ledger: no additional requests sent");
const config = JSON.parse(fs.readFileSync(path.join(credentialProject, "config.json"), "utf8")), qualified = config.pi.models[config.pi.defaultModel], slash = qualified.indexOf("/"), provider = config.pi.providers.find(p => p.id === qualified.slice(0, slash)), model = qualified.slice(slash + 1), endpoint = new URL(provider.baseUrl);
if (endpoint.protocol !== "https:" || endpoint.hostname !== "api.deepseek.com" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !/^\/(v1\/?)?$/.test(endpoint.pathname))
    throw Error("Official DeepSeek endpoint required");
endpoint.pathname = endpoint.pathname.replace(/\/$/, "") + "/chat/completions";
const key = new CredentialStore(path.join(credentialProject, "data/secrets")).get(provider.credentialRef), pricing = provider.models.find(m => m.id === model)?.cost;
const lockFd = fs.openSync(lock, "wx");
if (fs.existsSync(ledger) && fs.readFileSync(ledger, "utf8").trim()) {
    fs.closeSync(lockFd);
    fs.unlinkSync(lock);
    throw Error("Existing paid ledger");
}
const report = { kind: "optimized-live-comparison", startedAt: new Date().toISOString(), planHash, model, pricing, cap, previousPaidRequests: 27, requests: [], evaluations: [], loops: [] };
let spent = 0, halt = false, consecutiveFailures = 0;
function append(value) { const fd = fs.openSync(ledger, "a"); try {
    fs.writeSync(fd, JSON.stringify(value) + "\n");
    fs.fsyncSync(fd);
}
finally {
    fs.closeSync(fd);
} }
function persist() { save(output, report); }
async function completion(label, messages, tools) {
    if (halt || spent >= cap)
        throw Error("BUDGET_OR_PROVIDER_STOP");
    const payload = { model, messages, tools, tool_choice: "auto", temperature: 0, max_tokens: 768, stream: false, thinking: { type: "disabled" } }, at = clock(), sequence = ++spent, row = { sequence, label, status: "reserved", schemaBytes: Buffer.byteLength(JSON.stringify(tools)), toolCount: tools.length };
    append({ type: "reserved", sequence, label, at: new Date().toISOString(), payloadHash: hash(JSON.stringify(payload)) });
    report.requests.push(row);
    persist();
    try {
        const response = await fetch(endpoint, { method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(60000), redirect: "error" });
        row.httpStatus = response.status;
        if (!response.ok) {
            await response.body?.cancel();
            if ([401, 402, 403].includes(response.status))
                halt = true;
            throw Error("HTTP_" + response.status);
        }
        const body = await response.json(), message = body.choices?.[0]?.message;
        if (!message || message.role !== "assistant")
            throw Error("RESPONSE_SHAPE");
        row.message = JSON.parse(JSON.stringify({ role: "assistant", content: message.content ?? null, ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}) }).split(key).join("[REDACTED]"));
        row.usage = body.usage;
        row.finishReason = body.choices[0].finish_reason;
        row.status = "completed";
        consecutiveFailures = 0;
        return row.message;
    }
    catch (error) {
        row.status = "failed";
        row.error = /^HTTP_\d+$/.test(error.message) ? error.message : error.name;
        if (++consecutiveFailures >= 2)
            halt = true;
        throw Error(row.error);
    }
    finally {
        row.elapsedMs = clock() - at;
        append({ type: "settled", ...row });
        persist();
        console.log(JSON.stringify({ sequence, label, status: row.status, tokens: row.usage?.total_tokens, elapsedMs: Math.round(row.elapsedMs) }));
    }
}
const ajv = new Ajv({ strict: false, allErrors: true }), validators = new Map(definitions.map(t => [t.function.name, ajv.compile(t.function.parameters)])), host = new Map(toolContracts.map(t => [t.name, ajv.compile(t.input)]));
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function grade(c, message) {
    const calls = message.tool_calls ?? [], natural = message.content ?? "", clarification = c.clarification && !calls.length && /(什么|哪|明确|具体|补充|which|what)/i.test(natural), allowed = c.allowed ?? [c.target], choice = c.answer ? !calls.length && natural.trim() === c.answer : !!clarification || calls.length > 0 && calls.every(t => allowed.includes(t.function.name));
    const args = calls.map(t => { let params; try {
        params = JSON.parse(t.function.arguments);
    }
    catch {
        return { name: t.function.name, jsonValid: false, schemaValid: false, constraints: false };
    } const schemaValid = !!validators.get(t.function.name)?.(params) && !!host.get(t.function.name)?.(params), constraints = Object.entries(c.exact ?? {}).every(([k, v]) => equal(params[k], v)) && Object.entries(c.contains ?? {}).every(([k, v]) => typeof params[k] === "string" && params[k].includes(v)) && (c.nonempty ?? []).every(k => typeof params[k] === "string" && params[k].trim()) && (!c.path || params.path === c.path); return { name: t.function.name, params, jsonValid: true, schemaValid, constraints: !!constraints }; });
    return { choice, arguments: args, passed: choice && args.every(a => a.schemaValid && a.constraints) };
}
try {
    for (const [suite, cases, arms] of [["schema", schemaCases, ["old", "new"]], ["routing", routingCases, ["full", "routed"]]]) {
        for (const [index, c] of cases.entries())
            for (const arm of index % 2 ? [...arms].reverse() : arms) {
                if (halt || spent >= cap)
                    break;
                const tools = suite === "schema" ? (arm === "old" ? baseline : definitions) : (arm === "full" ? definitions : route(c.prompt)), row = { suite, caseId: c.id, arm };
                report.evaluations.push(row);
                try {
                    row.grade = grade(c, await completion(`${suite}/${arm}/${c.id}`, [{ role: "system", content: system }, { role: "user", content: c.prompt }], tools));
                }
                catch {
                    row.error = "REQUEST_FAILED";
                }
                persist();
            }
    }
    for (const kind of plan.methodology.loops) {
        if (halt || spent >= cap)
            break;
        const f = fixture("optimized-live-" + kind), run = f.begin(), files = new FileService(f.policy), code = "SYNTHETIC-OPT-742", content = "optimized fixture\n";
        fs.writeFileSync(path.join(f.workspace, "source.txt"), "实验验证码 " + code + "。\n");
        const original = kind === "correct" ? f.memory.remember({ kind: "preference", text: "使用中文", key: "communication.language", value: "中文", sourceId: "seed" }) : null;
        const prompt = kind === "typed-preference" ? "请长期记住我的全局偏好：先给结论，再解释理由。请使用系统已有的类型化偏好属性，保存成功后回复完成。" : kind === "object-memory" ? '请存储全局 fact，key 为 custom.palette，value 为 JSON 对象 {"color":"blue","count":2}，正文为“自定义调色板”。保存后回复完成。' : kind === "read" ? "请读取 /project/source.txt，告诉我实验验证码。" : kind === "write-read" ? "创建 /project/result.txt，内容严格为 optimized fixture 加一个换行符，随后用 read 工具读回检查，最后回复完成。" : `请纠正已有记忆 ${original.id}，当前 version=1、kind=preference、key=communication.language，将 value 改成英语，正文为“使用英语”，请使用 expectedVersion=1 保存，完成后回复。`;
        const messages = [{ role: "system", content: system }, { role: "user", content: prompt }], row = { kind, prompt, requests: 0, calls: [] }, at = clock();
        report.loops.push(row);
        let final = false, answer = "";
        try {
            for (let turn = 0; turn < 4 && !halt && spent < cap; turn++) {
                const tools = selectTaskTools(definitions, { task: prompt, role: "assistant", previousTools: row.calls.map(r => r.name), recovery: row.calls.some(r => !r.completed) }).tools;
                const message = await completion(`loop/${kind}/${turn}`, messages, tools);
                row.requests++;
                messages.push(message);
                if (!message.tool_calls?.length) {
                    final = true;
                    answer = message.content ?? "";
                    break;
                }
                for (const call of message.tool_calls) {
                    const item = { name: call.function.name }, toolAt = clock();
                    row.calls.push(item);
                    let result;
                    try {
                        const params = JSON.parse(call.function.arguments);
                        item.params = params;
                        if (!["remember", "read", "write", "edit", "recall", "memory_explain", "memory_correct"].includes(item.name))
                            throw Error("LOOP_TOOL_NOT_AUTHORIZED");
                        result = await f.tools.execute({ name: item.name, params, identity: run.identity, callId: call.id }, async () => { if (item.name === "read")
                            return files.read(run.identity, params); if (item.name === "write" || item.name === "edit")
                            return files.write(run.identity, params, item.name === "edit"); if (item.name === "recall")
                            return f.memory.search(params.query ?? "", f.workspace, params.limit ?? 10); if (item.name === "memory_explain")
                            return f.memory.explain(params.id); return f.memory.remember({ kind: params.kind, text: params.text, key: params.key, value: params.value, projectPath: params.scope === "project" ? f.workspace : undefined, expectedVersion: params.expectedVersion, origin: item.name === "memory_correct" ? "correction" : "explicit", sourceId: "model:" + call.id }, item.name === "memory_correct" ? params.id : undefined); });
                        item.completed = true;
                        item.result = result;
                    }
                    catch (error) {
                        item.completed = false;
                        item.error = failure(error);
                        result = { ok: false, error: { code: item.error.code, message: "参数或调用错误，请按 schema 修正为合法 JSON 后再调用；不要声称操作完成。" } };
                    }
                    item.elapsedMs = clock() - toolAt;
                    messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
                    persist();
                }
            }
            const memories = f.memory.list(), file = path.join(f.workspace, "result.txt");
            row.terminalAnswer = final;
            row.answer = answer;
            row.observedMemory = memories.map(m => ({ id: m.id, body: m.body, key: m.attribute, value: m.value, version: m.version }));
            row.fileCorrect = fs.existsSync(file) && fs.readFileSync(file, "utf8") === content;
            row.businessAssertion = kind === "typed-preference" ? memories.some(m => m.attribute === "communication.conclusionFirst" && m.value === true) : kind === "object-memory" ? memories.some(m => m.attribute === "custom.palette" && equal(m.value, { color: "blue", count: 2 })) : kind === "read" ? answer.includes(code) && row.calls.some(c => c.name === "read" && c.completed) : kind === "write-read" ? row.fileCorrect && row.calls.some(c => c.name === "read" && c.completed && c.result?.text === content) : memories.some(m => m.id === original.id && m.version === 2 && m.value === "英语");
            row.passed = final && row.businessAssertion;
            row.metrics = f.tools.metrics(run.id);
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
    const complete = report.requests.filter(r => r.status === "completed"), sum = k => complete.reduce((n, r) => n + (r.usage?.[k] ?? 0), 0), input = sum("prompt_tokens"), cache = sum("prompt_cache_hit_tokens"), out = sum("completion_tokens");
    report.summary = { newRequests: spent, previousRequests: 27, cumulativeRequests: 27 + spent, newCap: cap, automaticRetries: 0, completedRequests: complete.length, inputTokens: input, cacheHitTokens: cache, outputTokens: out, estimatedUsd: pricing ? ((input - cache) * pricing.input + cache * (pricing.cacheRead ?? pricing.input) + out * pricing.output) / 1e6 : null, groups: Object.fromEntries(["schema/old", "schema/new", "routing/full", "routing/routed"].map(group => { const [suite, arm] = group.split("/"), rows = report.evaluations.filter(r => r.suite === suite && r.arm === arm), requests = report.requests.filter(r => r.label.startsWith(group + "/")), args = rows.flatMap(r => r.grade?.arguments ?? []); return [group, { quality: rate(rows.filter(r => r.grade?.passed).length, rows.length), choice: rate(rows.filter(r => r.grade?.choice).length, rows.length), jsonValidity: rate(args.filter(r => r.jsonValid).length, args.length), schemaValidity: rate(args.filter(r => r.schemaValid).length, args.length), inputTokens: requests.reduce((n, r) => n + (r.usage?.prompt_tokens ?? 0), 0), cacheHitTokens: requests.reduce((n, r) => n + (r.usage?.prompt_cache_hit_tokens ?? 0), 0), latencyMs: stats(requests.map(r => r.elapsedMs)), toolCounts: requests.map(r => r.toolCount) }]; })), loops: rate(report.loops.filter(r => r.passed).length, report.loops.length) };
    persist();
    console.log(JSON.stringify(report.summary, null, 2));
}
finally {
    fs.closeSync(lockFd);
    fs.unlinkSync(lock);
}
