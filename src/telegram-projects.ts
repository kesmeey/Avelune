import path from "node:path";
import { statSync } from "node:fs";
import { canonicalPath, within } from "./policy.ts";

/** Messages from this class are fixed local diagnostics and may be sent to the bound chat. */
export class TelegramProjectError extends Error {
  constructor(message = "该目录尚未加入 Telegram 授权项目，请先在本机配置。使用 /projects 查看可用目录。") {
    super(message);
    this.name = "TelegramProjectError";
  }
}

export interface TelegramProject {
  id: string;
  path: string;
  configuredPaths: string[];
}

const pathKey = (value: string): string => process.platform === "win32" ? value.toLowerCase() : value;
const absolute = (value: string): boolean => path.isAbsolute(value) || /^[A-Za-z]:[\\/]/u.test(value) || /^\\\\/u.test(value);
const boundary = (value: string): boolean => !value || /^[\\/\s，。！？：,:!?]/u.test(value);

/** Only local configuration supplies roots. Telegram text can select a root, never add one. */
export class TelegramProjects {
  readonly projects: TelegramProject[];

  constructor(root: string, defaultPath: string, additionalPaths: string[] = []) {
    const projects: TelegramProject[] = [];
    const protectedDirectories = ["data", "memory"].map(name => path.join(root, name));
    for (const configured of [defaultPath, ...additionalPaths]) {
      const configuredPath = path.resolve(root, configured);
      let projectPath: string;
      try {
        projectPath = canonicalPath(configuredPath);
        if (!statSync(projectPath).isDirectory()) throw new Error("Not a directory");
        if (within(projectPath, root) || protectedDirectories.some(directory => within(directory, projectPath)))
          throw new Error("Protected controller directory");
      } catch {
        throw new TelegramProjectError("Telegram 授权目录不存在、已改变，或包含控制服务数据。请核对本机配置。");
      }
      const existing = projects.find(project => pathKey(project.path) === pathKey(projectPath));
      if (existing) { existing.configuredPaths.push(configuredPath); continue; }
      projects.push({ id: String(projects.length + 1), path: projectPath, configuredPaths: [configuredPath] });
    }
    this.projects = projects;
  }

  assertCurrent(project: TelegramProject): void {
    try {
      if (!statSync(project.path).isDirectory() || pathKey(canonicalPath(project.path)) !== pathKey(project.path)
        || project.configuredPaths.some(configured => pathKey(canonicalPath(configured)) !== pathKey(project.path)))
        throw new Error("Directory changed");
    } catch {
      throw new TelegramProjectError("Telegram 授权目录已改变，请核对本机配置后重启服务。");
    }
  }

  find(key: string): TelegramProject | undefined {
    const value = key.trim();
    const byId = this.projects.find(project => project.id === value);
    if (byId) return byId;
    const unquoted = /^(["'`])([\s\S]*)\1$/u.exec(value)?.[2] ?? value;
    if (!absolute(unquoted)) return undefined;
    let canonical: string;
    try { canonical = canonicalPath(unquoted); } catch { return undefined; }
    return this.projects.find(project => pathKey(project.path) === pathKey(canonical));
  }

  /** A leading absolute path routes one task; space-containing child paths must be quoted. */
  fromText(text: string): TelegramProject | undefined {
    let leading = text.trimStart();
    let explicit: string | undefined;
    const quote = leading[0];
    if (["\"", "'", "`"].includes(quote)) {
      const close = leading.indexOf(quote, 1);
      if (close < 0) {
        if (absolute(leading.slice(1))) throw new TelegramProjectError();
        return undefined;
      }
      const value = leading.slice(1, close);
      if (!absolute(value)) return undefined;
      explicit = value;
    } else {
      if (!absolute(leading)) return undefined;
      const normalized = process.platform === "win32" ? leading.replace(/\//g, "\\") : leading;
      // Matching a configured root before tokenization supports spaces in the root itself.
      const candidates = this.projects.flatMap(project => [project.path, ...project.configuredPaths])
        .sort((a, b) => b.length - a.length);
      const prefix = candidates.find(candidate => pathKey(normalized).startsWith(pathKey(candidate))
        && boundary(normalized.slice(candidate.length, candidate.length + 1)));
      if (prefix) {
        const tail = normalized.slice(prefix.length);
        explicit = /^[\\/]/u.test(tail) ? prefix + (tail.match(/^[^\s，。！？：,:!?]*/u)?.[0] ?? "") : prefix;
      } else explicit = leading.match(/^[^\s，。！？,!?]+/u)?.[0] ?? leading;
    }
    if (!absolute(explicit)) throw new TelegramProjectError();
    try {
      const canonical = canonicalPath(explicit);
      const project = [...this.projects].sort((a, b) => b.path.length - a.path.length)
        .find(candidate => within(candidate.path, canonical));
      if (!project) throw new TelegramProjectError();
      this.assertCurrent(project);
      return project;
    } catch (error) {
      if (error instanceof TelegramProjectError) throw error;
      throw new TelegramProjectError();
    }
  }
}
