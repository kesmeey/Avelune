import { randomUUID } from "node:crypto";
import type { AppDatabase } from "./database.ts";
import type { ScheduledTask } from "./tasks.ts";
import { canonicalPath } from "./policy.ts";

export class TaskService {
  private readonly database: AppDatabase;
  private readonly changed: (tasks: ScheduledTask[]) => void;
  constructor(
    database: AppDatabase,
    initial: ScheduledTask[],
    changed: (tasks: ScheduledTask[]) => void = () => {},
  ) {
    this.database = database;
    this.changed = changed;
    if (!database.setting("schedulesImported"))
      database.transaction(() => {
        for (const task of initial) this.put(task, false);
        database.setSetting("schedulesImported", true);
      });
  }
  list(): any[] {
    return this.database.sql
      .prepare("SELECT id,payload FROM schedules ORDER BY rowid")
      .all()
      .map((row) => ({ ...JSON.parse(String(row.payload)), id: row.id }));
  }

  put(input: any, notify = true): any {
    const name = String(input.name ?? "").trim();
    const prompt = String(input.prompt ?? "").trim();
    if (!name || name.length > 80 || !prompt || prompt.length > 20000)
      throw new Error("任务需要有效名称和执行内容");
    if (Boolean(input.time) === Boolean(input.at))
      throw new Error("循环时间与一次性时间需要选择一种");
    if (input.time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time))
      throw new Error("循环时间应为 HH:MM");
    if (input.at) {
      const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(
        input.at,
      );
      if (!match) throw new Error("一次性时间应为 YYYY-MM-DD HH:MM");
      const [, y, m, d, h, minute] = match.map(Number);
      const date = new Date(y, m - 1, d, h, minute);
      if (
        date.getFullYear() !== y ||
        date.getMonth() !== m - 1 ||
        date.getDate() !== d ||
        date.getHours() !== h ||
        date.getMinutes() !== minute
      )
        throw new Error("日期不存在");
    }
    if (
      input.days !== undefined &&
      (!Array.isArray(input.days) ||
        input.days.some(
          (day: number) => !Number.isInteger(day) || day < 1 || day > 7,
        ))
    )
      throw new Error("星期应为 1 至 7");
    const existing = this.list().find((task) =>
      input.id ? task.id === input.id : task.name === name,
    );
    const id = existing?.id ?? randomUUID();
    const mode = input.mode ?? "assist";
    if (!["assist", "research", "coding"].includes(mode))
      throw new Error("任务模式无效");
    const task = {
      id,
      name,
      prompt,
      mode,
      projectPath: input.projectPath ? canonicalPath(input.projectPath) : "",
      enabled: input.enabled !== false,
      ...(input.time ? { time: input.time } : { at: input.at }),
      ...(input.days ? { days: [...new Set(input.days)] } : {}),
    };
    this.database.sql
      .prepare(
        "INSERT INTO schedules(id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
      )
      .run(id, JSON.stringify(task));
    if (notify) this.changed(this.list());
    return task;
  }

  manage(input: any): any {
    if (input.op === "list") return this.list();
    if (input.op === "add" || input.op === "update") return this.put(input);
    const task = this.list().find(
      (task) => task.id === input.id || task.name === input.name,
    );
    if (!task) throw new Error("定时任务不存在");
    if (input.op === "delete")
      this.database.sql
        .prepare("DELETE FROM schedules WHERE id=?")
        .run(task.id);
    else if (["enable", "disable"].includes(input.op))
      return this.put({ ...task, enabled: input.op === "enable" });
    else throw new Error("任务操作无效");
    this.changed(this.list());
    return { id: task.id, deleted: true };
  }
}
