import fs from "node:fs";
import path from "node:path";
import { MemoryService } from "../src/memory-service.ts";
import { MemoryIndex } from "../src/memory-index.ts";
import { EmbeddingService } from "../src/embedding-service.ts";
import { project, fixture, clock, hash, rate, stats, save } from "./experiment-common.mjs";
// First paraphrase per fact reuses the public memory-quality fixture; the other two are new.
const facts = [
    ["food", "用户对花生过敏，饮食中必须避免花生和花生制品", ["饮食方面有什么需要避开的坚果", "用户不能吃哪种坚果", "帮用户准备零食时要避免什么食物"]],
    ["style", "用户希望回答先给结论，再提供简短的理由", ["回复时先说结果还是先解释过程", "答复应该先给出什么", "用户喜欢怎样的回答顺序"]],
    ["tz", "用户的工作时区是亚洲上海，使用北京时间", ["安排时间应该按哪个地区的钟表", "用户使用什么时区", "提醒事项应该按北京时间还是其他时区"]],
    ["runtime", "项目通过 Docker 容器限制执行器的文件和网络访问", ["运行命令如何避免影响宿主环境", "项目用什么技术隔离执行环境", "执行器的文件和网络权限怎样受限"]],
    ["db", "项目业务状态保存在本地 SQLite 数据库", ["聊天和任务的数据存在哪种数据库", "项目业务数据如何持久化", "本项目使用的本地数据库是什么"]],
    ["tools", "工具长输出存成产物，使用 artifactId 分段继续读取", ["命令日志太长被截断之后如何查看剩余内容", "长工具结果应该怎样继续读取", "artifactId 在输出过长时有什么用途"]],
    ["memory", "用户纠正偏好后立即生成新版本，后台候选不能覆盖新纠正", ["用户刚改过要求，异步整理能否写回旧内容", "后台记忆候选能覆盖用户的新纠正吗", "用户纠正偏好时怎样防止旧数据覆盖"]],
    ["cancel", "停止 PA 对话默认保留独立后台任务，级联停止才取消子任务", ["中止当前聊天时后台工作会一起终止吗", "默认停止聊天会取消独立后台任务吗", "怎样在停止对话时也取消子任务"]],
    ["owner", "李雷负责 PA42 项目的验收测试", ["PA42 的测试负责人是谁", "PA42 项目谁来做验收", "李雷负责这个项目的什么工作"]],
    ["entry", "HTTP 入口文件位于 src/main.ts", ["src/main.ts 是做什么的", "HTTP 服务的入口文件在哪里", "项目从哪个文件启动 HTTP 服务"]],
    ["port", "工作台监听本机端口 8787", ["8787 对应哪个服务", "工作台在本机哪个端口运行", "本地工作台的监听端口是多少"]],
    ["stack", "项目界面使用 Vue 3 和 TypeScript", ["前端采用什么技术栈", "界面用 Vue 还是其他框架", "前端框架和开发语言分别是什么"]],
];
const negatives = ["非洲大草原上的长颈鹿有多高", "请介绍太阳系中木星的卫星", "海底珊瑚礁生态环境", "量子色动力学的基本粒子", "喜马拉雅山脉如何形成", "鲸鱼怎样在水下交流", "为什么火星呈红色", "古埃及金字塔的修建过程", "巴赫创作了哪些管风琴曲", "光合作用的化学反应原理", "深海热泉有哪些动物", "北极熊的迁徙习性", "古希腊戏剧的发展历史", "紫外线对珊瑚的影响", "黑洞的事件视界是什么", "蜜蜂如何向同伴传递花源位置", "如何计算三角形的内切圆半径", "古罗马水道桥的结构特点", "袋鼠幼崽的生长过程", "恒星为什么会发生超新星爆炸", "雨林植物有哪些适应环境的方式", "南极冰盖的地质形成过程", "莎士比亚悲剧中的人物冲突", "双簧管与单簧管的音色差异", "海豚利用回声定位的原理", "火山喷发会形成哪些岩石", "古代丝绸之路经过哪些地区", "极光的颜色由什么决定", "蝴蝶的变态发育分几个阶段", "如何证明勾股定理"];
const plan = { version: 1, facts, negatives, qualityQueries: 36, latencyRepeats: 5, scopeFixture: "One contrasting project contains React/3000/张华. Its ID must never be returned to project A.", arms: ["keyword", "hybrid"], note: "Synthetic handcrafted cases, grouped by 12 facts; no held-out production dataset. Repeated latency measurements do not increase quality sample size." };
const model = JSON.parse(fs.readFileSync(path.join(project, "data/embedding-model.json"), "utf8"));
for (const file of model.files) {
    const full = path.join(project, "data/embedding-cache", model.model, model.revision, file.file);
    if (hash(fs.readFileSync(full)) !== file.sha256)
        throw Error("Embedding file hash differs: " + file.file);
}
const report = { kind: "offline-memory-ablation", startedAt: new Date().toISOString(), environment: { node: process.version, paidRequests: 0, model: model.model, revision: model.revision }, plan, planHash: hash(JSON.stringify(plan)), quality: {}, latency: {}, samples: [], negativeSamples: [] }, output = path.join(project, "docs/benchmarks/experiments-20261115-memory.json");
const f = fixture("memory-quality"), keyword = new MemoryService(f.db, f.memory.owner), embeddings = new EmbeddingService(path.join(project, "data/embedding-cache"), model.model, model.revision), index = new MemoryIndex(f.db, f.memory, embeddings);
try {
    const ids = new Map();
    for (const [key, text] of facts)
        ids.set(key, f.memory.remember({ kind: "project", text, projectPath: f.workspace, sourceId: "fixture:" + key }).id);
    const other = path.join(f.root, "other-project");
    fs.mkdirSync(other);
    const outside = f.memory.remember({ kind: "project", text: "另一个项目界面使用 React，服务端口 3000，负责人张华", projectPath: other });
    const indexingStart = clock();
    await index.process();
    report.indexing = { documents: 13, elapsedMs: clock() - indexingStart, status: index.status() };
    if (Number(report.indexing.status.vectors) !== 13)
        throw Error("Not all fixture memories were indexed");
    const arms = { keyword, hybrid: f.memory };
    for (const [arm, service] of Object.entries(arms)) {
        for (const [key, , queries] of facts)
            for (const [variant, query] of queries.entries()) {
                const runId = arm + ":" + key + ":" + variant, at = clock(), results = await service.search(query, f.workspace, 3, { runId });
                report.samples.push({ arm, key, variant, query, expectedId: ids.get(key), rank: results.findIndex(r => r.id === ids.get(key)) + 1, top: results.map(r => ({ id: r.id, body: r.body, version: r.version, semanticScore: r.semanticScore, retrieval: r.retrieval })), latencyMs: clock() - at, scopeLeak: results.some(r => r.id === outside.id) });
            }
        for (const query of negatives) {
            const results = await service.search(query, f.workspace, 3);
            report.negativeSamples.push({ arm, query, returned: results.length, results: results.map(r => ({ body: r.body, semanticScore: r.semanticScore })) });
        }
        const rows = report.samples.filter(r => r.arm === arm), neg = report.negativeSamples.filter(r => r.arm === arm);
        report.quality[arm] = { hitAt1: rate(rows.filter(r => r.rank === 1).length, rows.length), recallAt3: rate(rows.filter(r => r.rank > 0).length, rows.length), mrrAt3: rows.reduce((n, r) => n + (r.rank ? 1 / r.rank : 0), 0) / rows.length, scopeLeaks: rows.filter(r => r.scopeLeak).length, negativeFalsePositives: rate(neg.filter(r => r.returned > 0).length, neg.length), retrievalPaths: f.db.sql.prepare("SELECT path,count(*) count FROM memory_retrievals WHERE run_id LIKE ? GROUP BY path").all(arm + ":%") };
        const samples = [];
        for (let repeat = 0; repeat < 5; repeat++)
            for (const [, , queries] of facts)
                for (const query of queries) {
                    const at = clock();
                    await service.search(query, f.workspace, 3);
                    samples.push(clock() - at);
                }
        report.latency[arm] = { warmMilliseconds: stats(samples), samples };
        save(output, report);
    }
    report.finishedAt = new Date().toISOString();
    report.integrityPassed = report.quality.keyword.scopeLeaks === 0 && report.quality.hybrid.scopeLeaks === 0 && report.indexing.status.vectors === 13;
    save(output, report);
    console.log(JSON.stringify({ output, integrityPassed: report.integrityPassed, quality: report.quality, latency: Object.fromEntries(Object.entries(report.latency).map(([k, v]) => [k, v.warmMilliseconds])) }, null, 2));
}
finally {
    await index.stop();
    await f.close();
}
