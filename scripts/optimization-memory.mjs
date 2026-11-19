import fs from "node:fs";
import path from "node:path";
import { AppDatabase } from "../src/database.ts";
import { MemoryService } from "../src/memory-service.ts";
import { MemoryIndex, MEMORY_BGE_MINIMUM } from "../src/memory-index.ts";
import { MEMORY_IDENTIFIER_BOOST } from "../src/memory-ranking.ts";
import { EmbeddingService } from "../src/embedding-service.ts";
import { project, hash, save, stats, rate } from "./experiment-common.mjs";
import { baselineModules } from "./optimization-memory-baseline.mjs";
const prefix = path.join(project, "docs/benchmarks/optimization-20261115-memory");
const pilot = JSON.parse(fs.readFileSync(prefix + "-plan.json", "utf8"));
const independentHoldout = { facts: [
        ["metrics", "服务通过 9092 端口接收指标", ["指标收集服务监听哪个端口", "9092 端口用于什么"]],
        ["support", "客服队列由王珂负责轮值", ["客服队列该联系谁", "谁负责客服轮值"]],
        ["node", "开发环境使用 mise 固定 Node 24", ["Node 运行时版本用什么工具固定", "开发时要求使用哪个 Node 版本"]],
        ["order", "订单状态为 pending、paid 或 cancelled", ["订单有哪些合法状态", "paid 在什么状态集合中"]],
        ["upload", "图片最大上传体积为 8MiB", ["上传图片的大小限制是多少", "图片能上传多大"]],
        ["cleanup", "每周日04:20清理临时数据", ["临时数据何时定期清理", "每周清理安排在几点"]],
        ["mail", "收据邮件模板存放在 templates/receipt.html", ["收据邮件使用哪个模板文件", "templates/receipt.html 的用途是什么"]],
        ["login", "错误码 E401 表示登录已过期", ["E401 错误意味着什么", "登录过期会返回哪个错误码"]]
    ], negatives: ["石墨和金刚石为什么性质不同", "长颈鹿脖子有几节颈椎", "海星靠什么方式移动", "金星表面温度为什么很高", "唐代科举制度如何发展", "春分时太阳直射哪里", "小提琴音箱如何放大声音", "为什么肥皂泡会显示彩色", "骆驼如何适应沙漠缺水环境", "月球表面环形山如何形成", "燕子为什么会低空飞行", "天然橡胶来自哪种植物", "太阳黑子活动为何有周期性", "冰糖和白砂糖成分相同吗", "蜜蜂的社会组织结构是什么", "雾凇形成需要什么气象条件", "玄武岩与花岗岩有什么差别", "鸟类羽毛怎样提供升力", "二胡为什么只有两根弦", "为什么铁放置在潮湿环境会生锈"] };
const plan = { version: 2, createdBeforeFinalEvaluation: true, development: { pilotCalibration: pilot.calibration, previousEvaluation: pilot.heldout, previousRegression: pilot.regression }, finalHoldout: independentHoldout, policy: { queryRepresentation: "raw", bgeMinimum: MEMORY_BGE_MINIMUM, identifierBoost: MEMORY_IDENTIFIER_BOOST, genericLexicalFiltering: true }, rationale: "Reject the pilot instruction/.50 shortcut due to observed regression; raw/.45 had calibration 12/12 top3 and zero negatives. Generic Chinese fragment filtering and exact identifier support address distinct lexical/rank failure mechanisms. Previous evaluation is now development; only finalHoldout is unobserved before this plan.", limits: "Synthetic local fixtures; no claim of production distribution coverage or zero general false positives." };
const planFile = prefix + "-final-plan.json";
if (fs.existsSync(planFile) && hash(JSON.stringify(JSON.parse(fs.readFileSync(planFile, "utf8")))) !== hash(JSON.stringify(plan)))
    throw Error("Frozen final holdout plan changed");
save(planFile, plan);
const root = fs.mkdtempSync(path.join(project, "data/opt-memory-final-")), connections = [];
const historical = await baselineModules(path.join(root, "historical"));
const model = JSON.parse(fs.readFileSync(path.join(project, "data/embedding-model.json"), "utf8"));
for (const item of model.files)
    if (hash(fs.readFileSync(path.join(project, "data/embedding-cache", model.model, model.revision, item.file))) !== item.sha256)
        throw Error("Embedding model hash mismatch");
const embeddings = new EmbeddingService(path.join(project, "data/embedding-cache"), model.model, model.revision);
const report = { startedAt: new Date().toISOString(), planHash: hash(JSON.stringify(plan)), model: { name: model.model, revision: model.revision }, paidRequests: 0, sets: {} };
function newFixture(name, spec, old) {
    const dir = path.join(root, name + (old ? "-baseline" : "-optimized"));
    fs.mkdirSync(dir);
    const workspace = path.join(dir, "project");
    fs.mkdirSync(workspace);
    const db = new AppDatabase(path.join(dir, "state.sqlite")), memory = new (old ? historical.MemoryService : MemoryService)(db, "memory-evaluation");
    connections.push(db);
    const ids = new Map();
    for (const [key, text] of spec.facts)
        ids.set(key, memory.remember({ kind: "project", text, projectPath: workspace, sourceId: "synthetic:" + key }).id);
    const outside = path.join(dir, "other");
    fs.mkdirSync(outside);
    const foreign = memory.remember({ kind: "project", text: "另一个项目使用 React，服务端口 3000，负责人张华", projectPath: outside });
    const index = new (old ? historical.MemoryIndex : MemoryIndex)(db, memory, embeddings);
    return { dir, db, memory, workspace, ids, foreign, index };
}
async function evaluate(name, spec, old) {
    const f = newFixture(name, spec, old);
    for (let i = 0; i < Math.ceil((spec.facts.length + 1) / 16); i++)
        await f.index.process();
    if (f.index.status().vectors !== spec.facts.length + 1)
        throw Error("Incomplete index");
    const samples = [], latencies = [];
    for (const [key, , queries] of spec.facts)
        for (const query of queries) {
            const at = performance.now(), result = await f.memory.search(query, f.workspace, 3);
            samples.push({ key, query, rank: result.findIndex(r => r.id === f.ids.get(key)) + 1, scopeLeak: result.some(r => r.id === f.foreign.id), results: result.map(r => ({ body: r.body, semanticScore: r.semanticScore, retrieval: r.retrieval, score: r.score })) });
            latencies.push(performance.now() - at);
        }
    const negatives = [];
    for (const query of spec.negatives) {
        const result = await f.memory.search(query, f.workspace, 3);
        negatives.push({ query, scopeLeak: result.some(r => r.id === f.foreign.id), results: result.map(r => ({ body: r.body, semanticScore: r.semanticScore, retrieval: r.retrieval })) });
    }
    return { top1: rate(samples.filter(r => r.rank === 1).length, samples.length), top3: rate(samples.filter(r => r.rank > 0).length, samples.length), falsePositives: rate(negatives.filter(r => r.results.length).length, negatives.length), scopeLeaks: samples.concat(negatives).filter(r => r.scopeLeak).length, latencyMs: stats(latencies), samples, negatives };
}
try {
    for (const [i, [name, spec]] of [["regression", pilot.regression], ["previousEvaluation", pilot.heldout], ["finalHoldout", independentHoldout]].entries()) {
        const arms = {};
        for (const old of i % 2 ? [false, true] : [true, false])
            arms[old ? "baseline" : "optimized"] = await evaluate(name, spec, old);
        report.sets[name] = arms;
        save(prefix + "-results.json", report);
    }
    report.finishedAt = new Date().toISOString();
    report.integrityPassed = Object.values(report.sets).every(arms => Object.values(arms).every(r => r.scopeLeaks === 0));
    save(prefix + "-results.json", report);
    console.log(JSON.stringify({ integrityPassed: report.integrityPassed, sets: Object.fromEntries(Object.entries(report.sets).map(([name, arms]) => [name, Object.fromEntries(Object.entries(arms).map(([arm, r]) => [arm, { top1: r.top1, top3: r.top3, falsePositives: r.falsePositives, latencyMs: r.latencyMs }]))])) }, null, 2));
}
finally {
    await embeddings.close();
    for (const db of connections)
        db.close();
    if (path.dirname(root) !== path.join(project, "data") || !path.basename(root).startsWith("opt-memory-final-"))
        throw Error("escaped fixture");
    fs.rmSync(root, { recursive: true, force: true });
}
