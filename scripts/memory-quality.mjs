import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AppDatabase } from "../src/database.ts";
import { MemoryService } from "../src/memory-service.ts";
import { MemoryIndex } from "../src/memory-index.ts";
import { EmbeddingService, cosine } from "../src/embedding-service.ts";
const project = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const model = JSON.parse(
  readFileSync(path.join(project, "data/embedding-model.json"), "utf8"),
);
const root = mkdtempSync(path.join(project, "data", "quality-"));
const workspace = path.join(root, "project-a"),
  other = path.join(root, "project-b");
mkdirSync(workspace);
mkdirSync(other);
const db = new AppDatabase(path.join(root, "state.sqlite")),
  memory = new MemoryService(db, "synthetic-quality");
const index = new MemoryIndex(
  db,
  memory,
  new EmbeddingService(
    path.join(project, "data/embedding-cache"),
    model.model,
    model.revision,
  ),
);
const examples = [
  [
    "food",
    "用户对花生过敏，饮食中必须避免花生和花生制品",
    "饮食方面有什么需要避开的坚果",
  ],
  [
    "style",
    "用户希望回答先给结论，再提供简短的理由",
    "回复时先说结果还是先解释过程",
  ],
  [
    "tz",
    "用户的工作时区是亚洲上海，使用北京时间",
    "安排时间应该按哪个地区的钟表",
  ],
  [
    "runtime",
    "项目通过 Docker 容器限制执行器的文件和网络访问",
    "运行命令如何避免影响宿主环境",
  ],
  [
    "db",
    "项目业务状态保存在本地 SQLite 数据库",
    "聊天和任务的数据存在哪种数据库",
  ],
  [
    "tools",
    "工具长输出存成产物，使用 artifactId 分段继续读取",
    "命令日志太长被截断之后如何查看剩余内容",
  ],
  [
    "memory",
    "用户纠正偏好后立即生成新版本，后台候选不能覆盖新纠正",
    "用户刚改过要求，异步整理能否写回旧内容",
  ],
  [
    "cancel",
    "停止 PA 对话默认保留独立后台任务，级联停止才取消子任务",
    "中止当前聊天时后台工作会一起终止吗",
  ],
  ["owner", "李雷负责 PA42 项目的验收测试", "PA42 的测试负责人是谁"],
  ["entry", "HTTP 入口文件位于 src/main.ts", "src/main.ts 是做什么的"],
  ["port", "工作台监听本机端口 8787", "8787 对应哪个服务"],
  ["stack", "项目界面使用 Vue 3 和 TypeScript", "前端采用什么技术栈"],
];
const report = {
  model: model.model,
  revision: model.revision,
  checkedAt: new Date().toISOString(),
  queries: [],
  negatives: [],
};
try {
  const ids = new Map();
  for (const [key, text] of examples)
    ids.set(
      key,
      memory.remember({
        kind: "project",
        text,
        projectPath: workspace,
        sourceId: "quality:" + key,
      }).id,
    );
  const outside = memory.remember({
    kind: "project",
    text: "另一个项目界面使用 React，服务端口 3000，负责人张华",
    projectPath: other,
  });
  const start = performance.now();
  await index.process();
  report.indexMs = performance.now() - start;
  for (const [key, , query] of examples) {
    const at = performance.now(),
      result = await memory.search(query, workspace, 3),
      elapsed = performance.now() - at;
    const [q] = await index.embeddings.embed([query]);
    const v = JSON.parse(
      db.sql
        .prepare("SELECT vector FROM memory_vectors WHERE item_id=?")
        .get(ids.get(key)).vector,
    );
    report.queries.push({
      key,
      query,
      expected: ids.get(key),
      expectedScore: cosine(q, v),
      top: result[0]?.id,
      topText: result[0]?.body,
      topScore: result[0]?.semanticScore,
      hitAt1: result[0]?.id === ids.get(key),
      hitAt3: result.some((item) => item.id === ids.get(key)),
      latencyMs: elapsed,
      scopeLeak: result.some((item) => item.id === outside.id),
    });
  }
  for (const query of [
    "非洲大草原上的长颈鹿有多高",
    "请介绍太阳系中木星的卫星",
    "海底珊瑚礁生态环境",
    "量子色动力学的基本粒子",
  ]) {
    const result = await memory.search(query, workspace, 3);
    report.negatives.push({
      query,
      matches: result.length,
      topScore: result[0]?.semanticScore,
    });
  }
  report.top1 =
    report.queries.filter((row) => row.hitAt1).length / examples.length;
  report.recallAt3 =
    report.queries.filter((row) => row.hitAt3).length / examples.length;
  report.scopeLeaks = report.queries.filter((row) => row.scopeLeak).length;
  report.negativeFalsePositives = report.negatives.filter(
    (row) => row.matches > 0,
  ).length;
  const context = await memory.context({
    query: examples[0][2],
    projectPath: workspace,
    runId: "quality-context",
    role: "worker",
    task: { mode: "research", allowWrite: false },
    budget: 600,
    profileBudget: 100,
  });
  assert(context.totalChars <= 600);
  assert.equal(context.task.allowWrite, false);
  const latencies = report.queries
    .map((row) => row.latencyMs)
    .sort((a, b) => a - b);
  report.latency = {
    p50: latencies[Math.floor(latencies.length * 0.5)],
    p95: latencies[Math.floor(latencies.length * 0.95)],
  };
  report.passed =
    report.top1 >= 0.8 &&
    report.recallAt3 >= 0.9 &&
    report.scopeLeaks === 0 &&
    report.negativeFalsePositives === 0;
  if (process.argv.includes("--write-report"))
    writeFileSync(
      path.join(project, "docs/benchmarks/memory-quality.json"),
      JSON.stringify(report, null, 2),
    );
  console.log(JSON.stringify(report, null, 2));
  assert(report.passed, "中文真实向量检索未达到验收门槛");
} finally {
  await index.stop();
  db.close();
  assert(root.startsWith(path.join(project, "data") + path.sep));
  rmSync(root, { recursive: true, force: true });
}
