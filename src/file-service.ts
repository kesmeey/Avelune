import {
  openSync,
  closeSync,
  fstatSync,
  readSync,
  writeFileSync,
  renameSync,
  existsSync,
  realpathSync,
  statSync,
  mkdirSync,
  unlinkSync,
  constants,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  canonicalPath,
  within,
  type RunIdentity,
  type PolicyService,
} from "./policy.ts";
import { ConflictError, PermissionError } from "./application-errors.ts";

/** Host paths are derived from authenticated project identities, never from a container's claimed role. */
export class FileService {
  private readonly policy: PolicyService;
  private readonly controlRoot?: string;
  constructor(policy: PolicyService, controlRoot?: string) {
    this.policy = policy;
    this.controlRoot = controlRoot;
  }
  private target(identity: RunIdentity, value: string, write = false): string {
    const mapped =
      value === "/project"
        ? identity.projectPath
        : value.startsWith("/project/")
          ? path.join(identity.projectPath, value.slice(9))
          : path.resolve(identity.projectPath, value);
    const file = canonicalPath(mapped);
    this.policy.check(identity, write ? "files:write" : "files:read", file);
    const relative = path.relative(identity.projectPath, file);
    if (
      /(^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.ssh|\.aws|\.azure|\.kube|\.pi|\.codex|\.git|auth\.json|credentials(?:\.json)?|\.npmrc|\.netrc|\.git-credentials)(?:[\\/]|$)/i.test(
        relative,
      )
    )
      throw new PermissionError("私有配置与凭据目录不属于工具文件范围");
    if (
      this.controlRoot &&
      ["config.json", "data", "memory"].some((part) =>
        within(path.join(this.controlRoot!, part), file),
      )
    )
      throw new PermissionError("控制面配置与状态通过受限业务接口访问");
    return file;
  }
  read(
    identity: RunIdentity,
    input: { path: string; offset?: number; limit?: number },
  ): any {
    const file = this.target(identity, input.path),
      content = this.bytes(file);
    this.target(identity, file);
    if (content.includes(0)) throw new Error("二进制文件需先作为附件导入解析");
    const lines = content.toString("utf8").split(/\r?\n/),
      offset = input.offset ?? 1,
      limit = input.limit ?? 400;
    return {
      path: input.path,
      hash: createHash("sha256").update(content).digest("hex"),
      offset,
      totalLines: lines.length,
      nextOffset: Math.min(offset + limit, lines.length + 1),
      text: lines.slice(offset - 1, offset - 1 + limit).join("\n"),
    };
  }
  private bytes(file: string): Buffer {
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const before = fstatSync(fd);
      if (!before.isFile() || before.size > 8 * 1024 * 1024)
        throw new Error("文件需要是 8 MiB 内的普通文件");
      const buffer = Buffer.alloc(before.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(
          fd,
          buffer,
          length,
          buffer.length - length,
          null,
        );
        if (!count) break;
        length += count;
      }
      const after = fstatSync(fd);
      if (
        length !== before.size ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        canonicalPath(file) !== file
      )
        throw new ConflictError("读取期间文件发生变化");
      return buffer.subarray(0, length);
    } finally {
      closeSync(fd);
    }
  }
  write(
    identity: RunIdentity,
    input: {
      path: string;
      content?: string;
      oldText?: string;
      newText?: string;
      expectedHash?: string;
    },
    edit = false,
  ): any {
    const file = this.target(identity, input.path, true),
      exists = existsSync(file),
      before = exists ? this.bytes(file) : Buffer.alloc(0),
      hash = createHash("sha256").update(before).digest("hex");
    if (before.length > 8 * 1024 * 1024) throw new Error("文件超过可编辑大小");
    if (input.expectedHash && hash !== input.expectedHash)
      throw new ConflictError("文件内容已更新，请重新读取");
    let content = input.content ?? "";
    if (edit) {
      const old = input.oldText ?? "",
        text = before.toString("utf8");
      if (
        !old ||
        !text.includes(old) ||
        text.indexOf(old) !== text.lastIndexOf(old)
      )
        throw new ConflictError("替换片段未唯一匹配，请扩大匹配范围");
      content = text.replace(old, input.newText ?? "");
    }
    mkdirSync(path.dirname(file), { recursive: true });
    const parent = realpathSync.native(path.dirname(file));
    this.target(identity, file, true);
    const temporary = path.join(parent, ".pa-write-" + randomUUID());
    try {
      writeFileSync(temporary, content, {
        flag: "wx",
        mode: exists ? statSync(file).mode : 0o600,
      });
      if (
        realpathSync.native(path.dirname(file)) !== parent ||
        existsSync(file) !== exists ||
        (exists &&
          createHash("sha256").update(this.bytes(file)).digest("hex") !== hash)
      )
        throw new ConflictError("提交前文件或目录已变化");
      this.target(identity, file, true);
      renameSync(temporary, file);
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
    return {
      path: input.path,
      bytes: Buffer.byteLength(content),
      hash: createHash("sha256").update(content).digest("hex"),
    };
  }
}
