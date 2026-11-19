import path from "node:path";
import type { AppDatabase } from "./database.ts";
import {
  canonicalPath,
  within,
  type PolicyService,
  type RunIdentity,
} from "./policy.ts";
import { dockerCommand } from "./execution-backend.ts";
import { PermissionError, ConflictError } from "./application-errors.ts";
/** Execute filesystem syscalls inside the already authenticated runtime mount namespace. */
export async function isolatedFileOperation(
  db: AppDatabase,
  policy: PolicyService,
  identity: RunIdentity,
  action: string,
  input: any,
): Promise<any> {
  const relative =
    input.path === "/project"
      ? ""
      : input.path.startsWith("/project/")
        ? input.path.slice(9)
        : path.isAbsolute(input.path)
          ? path.relative(identity.projectPath, input.path)
          : input.path;
  const target = canonicalPath(path.resolve(identity.projectPath, relative));
  policy.check(
    identity,
    action === "read" ? "files:read" : "files:write",
    target,
  );
  if (!within(identity.projectPath, target))
    throw new PermissionError("文件超出执行范围");
  const row = db.sql
    .prepare(
      "SELECT id,resources FROM runtime_instances WHERE run_id=? AND status='running' ORDER BY created_at DESC LIMIT 1",
    )
    .get(identity.runId);
  if (!row) throw new PermissionError("本轮隔离执行环境尚未就绪");
  const resources = JSON.parse(String(row.resources));
  if (canonicalPath(resources.project) !== canonicalPath(identity.projectPath))
    throw new PermissionError("执行挂载与任务项目不一致");
  const result = await dockerCommand(
    [
      "exec",
      "-i",
      String(row.id),
      "timeout",
      "--signal=KILL",
      "20s",
      "node",
      "/app/src/file-worker.mjs",
    ],
    JSON.stringify({
      identity: { role: identity.role, mode: identity.mode },
      action,
      params: {
        ...input,
        path:
          "/project/" +
          path.relative(identity.projectPath, target).split(path.sep).join("/"),
      },
    }),
    25000,
  );
  let value;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    throw new Error("隔离文件操作没有有效回执，请核对实际结果");
  }
  if (!value.ok) {
    if (value.status === 409) throw new ConflictError(value.error);
    if (value.status === 403) throw new PermissionError(value.error);
    throw new Error(value.error ?? "文件操作失败");
  }
  return value.result;
}
