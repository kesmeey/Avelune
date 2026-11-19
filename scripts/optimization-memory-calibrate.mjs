import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AppDatabase } from "../src/database.ts";
import { EmbeddingService, cosine } from "../src/embedding-service.ts";
import { project, hash, save, stats, rate } from "./experiment-common.mjs";
import { baselineModules } from "./optimization-memory-baseline.mjs";
const prefix = path.join(project, "docs/benchmarks/optimization-20261115-memory");
const frozenPilot = prefix + "-plan.json";
const previous = fs.existsSync(frozenPilot)
    ? { plan: JSON.parse(fs.readFileSync(frozenPilot, "utf8")).regression }
    : JSON.parse(fs.readFileSync(path.join(project, "docs/benchmarks/experiments-20261115-memory.json"), "utf8"));
const calibration = { facts: [
        ["backup", "每天凌晨03:15执行自动备份", ["备份安排在几点执行", "每天的自动备份是什么时候"]],
        ["package", "项目使用 pnpm 管理 JavaScript 依赖", ["依赖管理工具是什么", "安装依赖应该用 pnpm 还是 npm"]],
        ["branch", "功能开发分支统一以 feature/ 开头", ["功能分支的命名约定是什么", "开发新功能时分支应使用哪个前缀"]],
        ["pdf", "客户交付文档导出为 PDF", ["交付文档采用什么文件格式", "发给客户的文件是 PDF 吗"]],
        ["room", "每周例会在松树会议室举行", ["每周开会应该去哪里", "周会在哪个会议室举行"]],
        ["manager", "吴敏负责供应商对接", ["供应商问题要联系谁", "谁负责与供应商沟通"]]
    ], negatives: ["为什么月亮总是同一面朝向地球", "南美洲安第斯山脉如何形成", "电子在磁场中如何运动", "松鼠冬季怎样储存食物", "钢琴踏板分别有什么作用", "冰川地貌有哪些种类", "古希腊雕塑有哪些特征", "为什么海水通常是咸的", "恒星的寿命与质量有什么关系", "紫罗兰的主要授粉方式", "恐龙在何时灭绝", "红细胞如何运输氧气"] };
const heldout = { facts: [
        ["limit", "api/rate-limit.ts 处理限流重试", ["限流重试的实现在哪个文件", "api/rate-limit.ts 有什么作用"]],
        ["store", "系统使用 PostgreSQL 16 记录交易", ["交易数据使用哪种数据库", "PostgreSQL 的版本号是多少"]],
        ["csv", "报表导出为 CSV，编码为 UTF-8", ["报表导出格式和编码是什么", "导出的报表需要哪种字符编码"]],
        ["time", "每天22:45进行数据备份", ["每天备份发生在几点", "晚上的备份时间是什么"]],
        ["blob", "附件上传到 Azure Blob 对象存储", ["附件存放在哪里", "上传文件使用哪个对象存储服务"]],
        ["ui", "前端使用 Svelte 5 框架", ["用户界面使用什么框架", "Svelte 框架采用哪个版本"]],
        ["signature", "支付回调签名算法是 HMAC-SHA256", ["支付回调怎样计算签名", "HMAC-SHA256 用在哪里"]],
        ["logging", "默认日志级别为 warn，输出到 logs/service.log", ["日志文件保存在哪个路径", "默认使用什么日志级别"]]
    ], negatives: ["企鹅在冰面上怎样保温", "板块俯冲会形成什么地形", "水稻的光周期反应是什么", "小提琴有几根弦", "古埃及人怎样制作纸莎草纸", "海龟产卵后会照顾幼崽吗", "土星的光环主要由什么组成", "地震纵波与横波有什么区别", "乳酸菌怎样参与发酵", "向日葵为什么会转向太阳", "珊瑚是动物还是植物", "鹦鹉为什么会模仿声音", "意大利文艺复兴的艺术特征", "北极燕鸥的迁徙路线", "火星上的奥林帕斯山有多高", "古代青铜器如何铸造", "章鱼的神经系统有什么特点", "岩浆冷却会形成什么岩石", "大气中的臭氧如何形成", "小麦在何时播种"] };
const candidates = ["instruction", "raw", "average"].flatMap(representation => [0.42, 0.45, 0.48, 0.50].map(minimum => ({ representation, minimum, anchorBoost: 0.035 })));
const plan = { version: 1, calibration, heldout, regression: { facts: previous.plan.facts, negatives: previous.plan.negatives }, candidates, selectionRule: "Calibration only: minimize negative-query false positives subject to recall@3 >= baseline, then maximize top1, then prefer instructed/less changed representation. Heldout and old regression are not used to select policy.", note: "Handcrafted synthetic fixtures, not an independent production test set. Heldout is frozen before extraction and never used for parameter choice." };
const planFile = prefix + "-plan.json";
if (fs.existsSync(planFile) && hash(JSON.stringify(JSON.parse(fs.readFileSync(planFile, "utf8")))) !== hash(JSON.stringify(plan)))
    throw Error("Frozen memory plan changed");
save(planFile, plan);
const model = JSON.parse(fs.readFileSync(path.join(project, "data/embedding-model.json"), "utf8"));
for (const item of model.files) {
    if (hash(fs.readFileSync(path.join(project, "data/embedding-cache", model.model, model.revision, item.file))) !== item.sha256)
        throw Error("Embedding model changed");
}
const embeddings = new EmbeddingService(path.join(project, "data/embedding-cache"), model.model, model.revision), cache = new Map();
async function embed(text) {
    if (!cache.has(text))
        cache.set(text, (await embeddings.embed([text], undefined, { timeoutMs: 15000 }))[0]);
    return cache.get(text);
}
const root = fs.mkdtempSync(path.join(project, "data/", "opt-memory-")), report = { startedAt: new Date().toISOString(), planHash: hash(JSON.stringify(plan)), paidRequests: 0, model, methodNote: "Pilot anchorBoost field was reserved, not active: pilot ranking uses the historical MemoryService. Pilot evaluation is development after inspection; it is not final holdout.", calibration: [], evaluation: {} };
const { MemoryService } = await baselineModules(path.join(root, "historical"));
const connections = [];
function anchors(query) { return [...new Set(query.match(/[a-zA-Z][a-zA-Z0-9_./-]*|\b\d{2,}\b/g) ?? [])].filter(x => x.length >= 2).map(x => x.toLowerCase()); }
async function dataset(name, spec) {
    const workspace = path.join(root, name);
    fs.mkdirSync(workspace);
    const db = new AppDatabase(path.join(workspace, "state.sqlite")), memory = new MemoryService(db, "synthetic-calibration"), ids = new Map(), vectors = new Map();
    connections.push(db);
    for (const [key, text] of spec.facts) {
        const row = memory.remember({ kind: "project", text, projectPath: workspace, sourceId: "synthetic:" + key });
        ids.set(key, row.id);
        vectors.set(row.id, await embed(text));
    }
    const foreignPath = path.join(root, name + "-outside");
    fs.mkdirSync(foreignPath);
    const foreign = memory.remember({ kind: "project", text: "另一个项目使用 Ember 4，数据存在 MariaDB，负责人张珊", projectPath: foreignPath });
    vectors.set(foreign.id, await embed(foreign.body));
    const queries = spec.facts.flatMap(([key, , queries]) => queries.map(query => ({ query, expected: ids.get(key) }))).concat(spec.negatives.map(query => ({ query, expected: null })));
    for (const { query } of queries) {
        await embed(query);
        await embed("为这个句子生成表示以用于检索相关文章：" + query);
    }
    return { db, memory, workspace, ids, vectors, queries, foreign };
}
function attach(data, policy) { data.memory.attachSemantic(async (query, items) => { const raw = cache.get(query), instruction = cache.get("为这个句子生成表示以用于检索相关文章：" + query); return items.map(item => { const vector = data.vectors.get(item.id), a = cosine(instruction, vector), b = cosine(raw, vector), score = policy.representation === "raw" ? b : policy.representation === "average" ? (a + b) / 2 : a; return { ...item, semanticScore: score }; }).filter(item => item.semanticScore >= policy.minimum).sort((a, b) => b.semanticScore - a.semanticScore).slice(0, 30); }); }
async function evaluate(data, policy) {
    attach(data, policy);
    const rows = [];
    for (const sample of data.queries) {
        const found = await data.memory.search(sample.query, data.workspace, 3);
        rows.push({ ...sample, rank: sample.expected ? found.findIndex(x => x.id === sample.expected) + 1 : null, scopeLeak: found.some(x => x.id === data.foreign.id), results: found.map(x => ({ id: x.id, body: x.body, semanticScore: x.semanticScore, retrieval: x.retrieval })) });
    }
    const positive = rows.filter(x => x.expected), negative = rows.filter(x => !x.expected);
    return { policy, top1: rate(positive.filter(x => x.rank === 1).length, positive.length), top3: rate(positive.filter(x => x.rank > 0).length, positive.length), falsePositive: rate(negative.filter(x => x.results.length).length, negative.length), scopeLeaks: rows.filter(x => x.scopeLeak).length, rows };
}
try {
    const data = await dataset("calibration", calibration), baseline = await evaluate(data, { representation: "instruction", minimum: 0.42 });
    report.baselineCalibration = baseline;
    for (const policy of candidates)
        report.calibration.push(await evaluate(data, policy));
    const selected = report.calibration.filter(x => x.top3.passed >= baseline.top3.passed).sort((a, b) => a.falsePositive.passed - b.falsePositive.passed || b.top1.passed - a.top1.passed || ["instruction", "raw", "average"].indexOf(a.policy.representation) - ["instruction", "raw", "average"].indexOf(b.policy.representation) || a.policy.minimum - b.policy.minimum)[0];
    report.selected = selected.policy;
    save(prefix + "-calibration.json", report);
    for (const [name, spec] of [["heldout", heldout], ["regression", plan.regression]]) {
        const d = await dataset(name, spec);
        report.evaluation[name] = { baseline: await evaluate(d, { representation: "instruction", minimum: 0.42 }), optimized: await evaluate(d, selected.policy) };
    }
    report.finishedAt = new Date().toISOString();
    save(prefix + "-analysis.json", report);
    console.log(JSON.stringify({ selected: report.selected, calibration: report.calibration.map(({ policy, top1, top3, falsePositive }) => ({ policy, top1: top1.passed, top3: top3.passed, falsePositive: falsePositive.passed })), evaluation: Object.fromEntries(Object.entries(report.evaluation).map(([name, arms]) => [name, Object.fromEntries(Object.entries(arms).map(([arm, r]) => [arm, { top1: r.top1, top3: r.top3, falsePositive: r.falsePositive }]))])) }, null, 2));
}
finally {
    await embeddings.close();
    for (const db of connections)
        db.close();
    if (!path.basename(root).startsWith("opt-memory-") || path.dirname(root) !== path.join(project, "data"))
        throw Error("fixture escaped");
    fs.rmSync(root, { recursive: true, force: true });
}
