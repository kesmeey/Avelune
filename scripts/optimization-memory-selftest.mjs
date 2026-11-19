import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AppDatabase } from "../src/database.ts";
import { MemoryService } from "../src/memory-service.ts";
import { MemoryIndex } from "../src/memory-index.ts";
import { memoryLexicalEvidence } from "../src/memory-ranking.ts";
import { project } from "./experiment-common.mjs";
function fixture(t) {
    const root = fs.mkdtempSync(path.join(project, "data/opt-memory-test-")), workspace = path.join(root, "project");
    fs.mkdirSync(workspace);
    const db = new AppDatabase(path.join(root, "state.sqlite")), memory = new MemoryService(db, "owner");
    t.after(() => { db.close(); assert.equal(path.dirname(root), path.join(project, "data")); assert(path.basename(root).startsWith("opt-memory-test-")); fs.rmSync(root, { recursive: true, force: true }); });
    return { root, workspace, db, memory };
}
test("exact identifiers respect boundaries and file punctuation", () => {
    assert.equal(memoryLexicalEvidence("E401", "错误码 E4010").identifierCoverage, 0);
    assert.equal(memoryLexicalEvidence("Node 24", "Node 124").identifierCoverage, .5);
    assert.equal(memoryLexicalEvidence("main.ts", "入口 src/main.ts").identifierCoverage, 1);
    assert.equal(memoryLexicalEvidence("8MiB", "上限8MiB").identifierCoverage, 1);
});
test("generic question fragments provide no independent lexical evidence", () => {
    assert.equal(memoryLexicalEvidence("系统是什么", "项目系统使用数据库").contentMatches, 0);
    assert(memoryLexicalEvidence("数据备份时间", "每天进行数据备份").contentMatches > 0);
});
test("structured identifier evidence outranks a generic higher vector score", async (t) => {
    const f = fixture(t), entry = f.memory.remember({ kind: "project", text: "HTTP 入口位于 src/main.ts", projectPath: f.workspace }), generic = f.memory.remember({ kind: "project", text: "项目通过容器限制访问", projectPath: f.workspace });
    f.memory.attachSemantic(async () => [{ ...generic, semanticScore: .75 }, { ...entry, semanticScore: .45 }]);
    const result = await f.memory.search("项目从哪个文件启动 HTTP 服务", f.workspace, 3);
    assert.equal(result[0].id, entry.id);
});
test("hybrid search rejects generic fragment-only matches", async (t) => {
    const f = fixture(t);
    f.memory.remember({ kind: "project", text: "系统使用 PostgreSQL 记录交易", projectPath: f.workspace });
    f.memory.attachSemantic(async () => []);
    assert.equal((await f.memory.search("系统是什么", f.workspace, 3)).length, 0);
});
test("semantic-only paraphrase remains available without keyword overlap", async (t) => {
    const f = fixture(t), target = f.memory.remember({ kind: "project", text: "饮食必须排除花生制品", projectPath: f.workspace });
    f.memory.attachSemantic(async () => [{ ...target, semanticScore: .7 }]);
    assert.equal((await f.memory.search("坚果过敏怎么办", f.workspace, 3))[0].id, target.id);
});
test("unavailable vectors preserve keyword fallback and record its cause", async (t) => {
    const f = fixture(t), item = f.memory.remember({ kind: "project", text: "系统使用 PostgreSQL 记录交易", projectPath: f.workspace });
    f.memory.attachSemantic(async () => { throw Error("synthetic unavailable"); });
    const result = await f.memory.search("PostgreSQL", f.workspace, 3, { runId: "fallback" });
    assert.equal(result[0].id, item.id);
    assert.equal(f.db.sql.prepare("SELECT path FROM memory_retrievals WHERE run_id='fallback'").get().path, "keyword_fallback");
});
test("scope and version gates still apply before vector scoring", async (t) => {
    const f = fixture(t), other = path.join(f.root, "other");
    fs.mkdirSync(other);
    const mine = f.memory.remember({ kind: "project", text: "项目使用 Alpine", projectPath: f.workspace }), outside = f.memory.remember({ kind: "project", text: "项目使用 Ubuntu", projectPath: other });
    const embeddings = { model: "synthetic", revision: "1", embed: async () => [[1, 0]], close: async () => { } };
    const index = new MemoryIndex(f.db, f.memory, embeddings);
    await index.process();
    const result = await f.memory.search("运行环境", f.workspace, 10);
    assert(result.some(r => r.id === mine.id));
    assert(!result.some(r => r.id === outside.id));
    f.memory.remember({ kind: "project", text: "项目使用 Debian", projectPath: f.workspace, expectedVersion: 1 }, mine.id);
    const beforeReindex = await f.memory.search("Debian", f.workspace, 10);
    assert(!beforeReindex.some(r => r.version === 1));
    await index.stop();
});
