import { readdirSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { canonicalPath } from "./policy.ts";
export function protectedMounts(
  project: string,
  controlRoot: string,
  scratch: string,
): string[] {
  const emptyFile = path.join(scratch, "empty-file"),
    emptyDirectory = path.join(scratch, "empty-directory");
  mkdirSync(emptyDirectory, { recursive: true });
  if (!existsSync(emptyFile)) writeFileSync(emptyFile, "");
  const flags: string[] = [];
  let visited = 0;
  const inspect = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (++visited > 50000)
        throw new Error("项目范围超过隔离预检预算，请选择更具体的项目目录");
      const source = path.join(directory, entry.name),
        target =
          "/project/" +
          path.relative(project, source).split(path.sep).join("/");
      if (source.includes(",")) throw new Error("隔离挂载路径不能含逗号");
      const sensitive =
        /^\.env(?:\..*)?$|^(?:auth|credentials)\.json$|^credentials$|^\.npmrc$|^\.pypirc$|^\.netrc$|^\.git-credentials$|^id_(rsa|ed25519)$/i.test(
          entry.name,
        ) ||
        [".ssh", ".aws", ".azure", ".kube", ".pi", ".codex"].includes(
          entry.name,
        );
      const control =
        (canonicalPath(project) === canonicalPath(controlRoot) &&
          directory === project &&
          ["config.json", "data", "memory"].includes(entry.name)) ||
        canonicalPath(source) ===
          canonicalPath(path.join(controlRoot, "workspace", "attachments"));
      if (sensitive || control)
        flags.push(
          "--mount",
          `type=bind,source=${entry.isDirectory() ? emptyDirectory : emptyFile},target=${target},readonly`,
        );
      else if (entry.name === ".git")
        flags.push(
          "--mount",
          `type=bind,source=${source},target=${target},readonly`,
        );
      else if (
        entry.isDirectory() &&
        !["node_modules", "vendor", "dist", "build", ".cache", ".git"].includes(
          entry.name,
        )
      )
        inspect(source);
      if (flags.length > 256)
        throw new Error("敏感资源挂载数量超限，请缩小项目范围");
    }
  };
  inspect(project);
  return flags;
}
