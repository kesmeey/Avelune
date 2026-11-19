import type { AppDatabase } from "./database.ts";
import type { MemoryService, MemoryKind } from "./memory-service.ts";
import { DurableJobs, JobDeferred } from "./durable-jobs.ts";

export class MemoryMaintenance {
  private readonly db: AppDatabase;
  private readonly memory: MemoryService;
  private readonly jobs: DurableJobs;
  constructor(
    db: AppDatabase,
    memory: MemoryService,
    jobs: DurableJobs,
    extract: (prompt: string, signal: AbortSignal) => Promise<string>,
    ready: () => boolean,
  ) {
    this.db = db;
    this.memory = memory;
    this.jobs = jobs;
    jobs.register("memory_extract", {
      replaySafe: true,
      concurrency: 1,
      timeoutMs: 90000,
      execute: async (payload, signal) => {
        if (!ready()) throw new JobDeferred("等待可用的模型配置");
        const sources = payload.sourceIds
          .map(
            (id: string) =>
              db.sql
                .prepare(
                  "SELECT id,text,conversation_id,role FROM messages WHERE id=?",
                )
                .get(id) ??
              db.sql
                .prepare(
                  "SELECT id,body AS text,conversation_id,'tool' AS role FROM memory_source_records WHERE id=?",
                )
                .get(id),
          )
          .filter(
            (row: any) =>
              row &&
              ["user", "tool"].includes(row.role) &&
              row.conversation_id === payload.conversationId &&
              !memory.excluded(String(row.id)),
          );
        if (!sources.length)
          return { proposals: 0, reason: "来源为空或已排除" };
        const baseline = memory
          .list({ projectPath: payload.projectPath })
          .map((item) => ({
            id: item.id,
            version: item.version,
            kind: item.kind,
            key: item.attribute,
            scope: item.scope,
            body: item.body,
          }));
        const prompt = `从用户原始输入提取需要长期保留的偏好、项目决策、事实或经验。role=tool 是控制器确认的真实执行回执，只能用于事实与成功/失败经验，不能证明用户偏好。当前任务的临时命令和执行授权不写入长期记忆。不把助手自己的判断当作用户事实。只输出 JSON 数组，每项 {kind,text,key?,value?,scope:"global|project",targetId?,sourceId,quote}。sourceId 必须来自下面 sources，quote 必须是对应原始输入或执行回执的准确子串。不确定则省略。推断只形成候选，不自动生效。最多 20 项。现有条目供核对重复与冲突，不能作为新来源。\n${JSON.stringify({ sources, baseline })}`;
        const raw = await extract(prompt, signal);
        signal.throwIfAborted();
        const body = raw
          .trim()
          .replace(/^```(?:json)?\s*/i, "")
          .replace(/\s*```$/, "");
        const candidates = JSON.parse(body);
        if (!Array.isArray(candidates) || candidates.length > 20)
          throw new Error("记忆整理未返回有效候选数组");
        let count = 0,
          ignored = 0;
        for (const candidate of candidates) {
          signal.throwIfAborted();
          const source = sources.find(
            (row: any) => row.id === candidate.sourceId,
          );
          if (
            !source ||
            typeof candidate.quote !== "string" ||
            candidate.quote.length < 2 ||
            !String(source.text).includes(candidate.quote) ||
            memory.excluded(candidate.sourceId)
          ) {
            ignored++;
            continue;
          }
          const kind: MemoryKind = candidate.kind;
          if (
            source.role === "tool" &&
            ["profile", "preference"].includes(kind)
          ) {
            ignored++;
            continue;
          }
          if (
            ![
              "profile",
              "preference",
              "project",
              "experience",
              "fact",
            ].includes(kind) ||
            typeof candidate.text !== "string" ||
            candidate.text.length > 2000
          ) {
            ignored++;
            continue;
          }
          const projectPath =
            candidate.scope === "project" ? payload.projectPath : "";
          if (kind === "project" && !projectPath) {
            ignored++;
            continue;
          }
          const target = candidate.targetId
            ? baseline.find(
                (row: any) =>
                  row.id === candidate.targetId && row.scope === projectPath,
              )
            : candidate.key
              ? baseline.find(
                  (row: any) =>
                    row.key === candidate.key &&
                    row.kind === kind &&
                    row.scope === projectPath,
                )
              : undefined;
          if (candidate.targetId && !target) {
            ignored++;
            continue;
          }
          if (
            baseline.some(
              (row: any) =>
                row.scope === projectPath && row.body === candidate.text,
            )
          ) {
            ignored++;
            continue;
          }
          // Read the baseline version again at commit; user corrections win over stale extraction.
          if (target && memory.get(target.id)?.version !== target.version) {
            ignored++;
            continue;
          }
          if (
            !target &&
            candidate.key &&
            memory
              .list({ projectPath })
              .some(
                (item) =>
                  item.scope === projectPath &&
                  item.attribute === candidate.key &&
                  item.kind === kind,
              )
          ) {
            ignored++;
            continue;
          }
          memory.propose(
            {
              kind,
              text: candidate.text,
              key: candidate.key,
              value: candidate.value,
              projectPath,
              sourceId: candidate.sourceId,
              sourceType: "message",
              rootSourceIds: memory.sourceRoots(candidate.sourceId),
              expectedVersion: target?.version,
              origin: "inferred",
              reason: "后台整理，待用户确认",
            },
            target?.id,
          );
          count++;
        }
        return {
          proposals: count,
          ignored,
          sources: sources.map((row: any) => row.id),
        };
      },
    });
  }
  enqueue(
    requestId: string,
    conversationId: string,
    projectPath: string,
  ): unknown {
    const sourceId = "user:" + requestId;
    if (!this.db.sql.prepare("SELECT 1 FROM messages WHERE id=?").get(sourceId))
      return undefined;
    this.memory.sourceRoots(sourceId, undefined, "message");
    return this.jobs.enqueue("memory_extract", requestId, {
      sourceIds: [sourceId],
      conversationId,
      projectPath,
    });
  }
  enqueueOutcome(
    jobId: string,
    requestId: string | undefined,
    conversationId: string,
    projectPath: string,
  ): unknown {
    const sourceIds: string[] = [];
    if (
      requestId &&
      this.db.sql
        .prepare("SELECT 1 FROM messages WHERE id=?")
        .get("user:" + requestId)
    )
      sourceIds.push("user:" + requestId);
    for (const receipt of this.db.sql
      .prepare(
        "SELECT o.* FROM tool_operations o JOIN runs r ON r.id=o.run_id WHERE (r.id=? OR r.parent_run_id=?) AND r.conversation_id=? AND o.name='bash' AND o.status='completed'",
      )
      .all(jobId, jobId, conversationId)) {
      const id = "tool:" + receipt.run_id + ":" + receipt.call_id;
      this.db.sql
        .prepare(
          "INSERT OR IGNORE INTO memory_source_records VALUES(?,?,?,?,?,?)",
        )
        .run(
          id,
          receipt.run_id,
          receipt.call_id,
          conversationId,
          String(receipt.result).slice(0, 8000),
          receipt.updated_at,
        );
      this.memory.sourceRoots(id, undefined, "tool");
      sourceIds.push(id);
    }
    if (!sourceIds.length) return;
    return this.jobs.enqueue("memory_extract", "outcome:" + jobId, {
      sourceIds,
      conversationId,
      projectPath,
    });
  }
}
