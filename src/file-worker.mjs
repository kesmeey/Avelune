import { FileService } from "./file-service.ts";
import { within } from "./policy.ts";
try {
  let text = "",
    bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) throw new Error("文件参数超限");
    text += chunk;
  }
  const request = JSON.parse(text),
    identity = { ...request.identity, projectPath: "/project" },
    files = new FileService(
      {
        check: (_identity, _action, resource) => {
          if (!within("/project", resource))
            throw new Error("文件超出挂载项目");
        },
      },
      "/app",
    );
  const result =
    request.action === "read"
      ? files.read(identity, request.params)
      : files.write(identity, request.params, request.action === "edit");
  process.stdout.write(JSON.stringify({ ok: true, result }));
} catch (error) {
  process.stdout.write(
    JSON.stringify({
      ok: false,
      error: error.message,
      code: error.code,
      status: error.status,
    }),
  );
  process.exitCode = 1;
}
