import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  openSync,
  fsyncSync,
  closeSync,
  unlinkSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

/** Windows values use CurrentUser DPAPI; portable installations use a separate 0600 key. */
export class CredentialStore {
  private readonly directory: string;
  private readonly file: string;
  private readonly portable: boolean;
  private readonly cache = new Map<string, string>();
  constructor(directory: string, options: { portable?: boolean } = {}) {
    this.directory = directory;
    this.file = path.join(directory, "credentials.json");
    this.portable = options.portable ?? process.platform !== "win32";
    mkdirSync(directory, { recursive: true });
  }
  private entries(): Record<string, any> {
    if (!existsSync(this.file)) return {};
    const parsed = JSON.parse(readFileSync(this.file, "utf8"));
    if (
      parsed.version !== 1 ||
      !parsed.entries ||
      typeof parsed.entries !== "object"
    )
      throw new Error("凭据存储格式损坏");
    return parsed.entries;
  }
  private key(): Buffer {
    const file = path.join(this.directory, "credential-key");
    if (!existsSync(file))
      try {
        writeFileSync(file, randomBytes(32), { mode: 0o600, flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    const key = readFileSync(file);
    if (key.length !== 32) throw new Error("凭据密钥文件损坏");
    return key;
  }
  private dpapi(value: Buffer, decrypt: boolean): Buffer {
    const command = `Add-Type -AssemblyName System.Security; $value=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $result=[Security.Cryptography.ProtectedData]::${decrypt ? "Unprotect" : "Protect"}($value,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Write([Convert]::ToBase64String($result))`;
    const executable = path.join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const result = spawnSync(
      executable,
      ["-NoProfile", "-NonInteractive", "-Command", command],
      {
        input: value.toString("base64"),
        encoding: "utf8",
        timeout: 10000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
    );
    if (result.error || result.status !== 0)
      throw new Error("当前 Windows 用户无法处理凭据存储");
    return Buffer.from(result.stdout.trim(), "base64");
  }
  put(id: string, value: string): string {
    return this.withLock(() => this.save(id, value));
  }
  private save(id: string, value: string): string {
    if (
      !/^[\w:./-]{1,300}$/.test(id) ||
      typeof value !== "string" ||
      value.length > 200000
    )
      throw new Error("凭据标识或内容无效");
    const entries = this.entries();
    let record: any;
    if (this.portable) {
      const iv = randomBytes(12),
        cipher = createCipheriv("aes-256-gcm", this.key(), iv);
      const encrypted = Buffer.concat([
        cipher.update(value, "utf8"),
        cipher.final(),
      ]);
      record = {
        scheme: "aes-256-gcm",
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        value: encrypted.toString("base64"),
      };
    } else
      record = {
        scheme: "dpapi-current-user",
        value: this.dpapi(Buffer.from(value, "utf8"), false).toString("base64"),
      };
    entries[id] = { ...record, updatedAt: new Date().toISOString() };
    const temporary = this.file + ".tmp-" + randomBytes(8).toString("hex");
    writeFileSync(temporary, JSON.stringify({ version: 1, entries }), {
      mode: 0o600,
      flag: "wx",
    });
    const fd = openSync(temporary, "r+");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, this.file);
    this.cache.set(id, value);
    return "credential:" + id;
  }
  private withLock<T>(action: () => T): T {
    const lock = path.join(this.directory, "credentials.lock"),
      nonce = randomBytes(12).toString("hex"),
      until = Date.now() + 10000;
    for (;;) {
      try {
        const fd = openSync(lock, "wx", 0o600);
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, nonce }));
        } finally {
          closeSync(fd);
        }
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (Date.now() > until) throw new Error("凭据存储正在被其他进程使用");
        try {
          const owner = JSON.parse(readFileSync(lock, "utf8"));
          try {
            process.kill(owner.pid, 0);
          } catch (failure) {
            if ((failure as NodeJS.ErrnoException).code === "ESRCH")
              unlinkSync(lock);
          }
        } catch {}
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    try {
      return action();
    } finally {
      try {
        if (JSON.parse(readFileSync(lock, "utf8")).nonce === nonce)
          unlinkSync(lock);
      } catch {}
    }
  }
  get(reference: string): string {
    const id = reference.replace(/^credential:/, "");
    const cached = this.cache.get(id);
    if (cached !== undefined) return cached;
    const record = this.entries()[id];
    if (!record) throw new Error("所需凭据尚未配置");
    let clear: Buffer;
    if (record.scheme === "dpapi-current-user")
      clear = this.dpapi(Buffer.from(record.value, "base64"), true);
    else if (record.scheme === "aes-256-gcm") {
      const cipher = createDecipheriv(
        "aes-256-gcm",
        this.key(),
        Buffer.from(record.iv, "base64"),
      );
      cipher.setAuthTag(Buffer.from(record.tag, "base64"));
      clear = Buffer.concat([
        cipher.update(Buffer.from(record.value, "base64")),
        cipher.final(),
      ]);
    } else throw new Error("凭据加密方式不受支持");
    const value = clear.toString("utf8");
    this.cache.set(id, value);
    return value;
  }
  has(reference: string): boolean {
    return !!this.entries()[reference.replace(/^credential:/, "")];
  }
  list(): any[] {
    return Object.entries(this.entries()).map(([id, record]) => ({
      id,
      scheme: record.scheme,
      updatedAt: record.updatedAt,
    }));
  }
}

export function resolveCredentialRefs(root: string, config: any): any {
  if (
    ![config.gui?.token, config.pi?.tavilyKey, config.pi?.aliyunKey].some(
      (value) => typeof value === "string" && value.startsWith("credential:"),
    )
  )
    return config;
  const store = new CredentialStore(path.join(root, "data", "secrets"));
  for (const [object, key] of [
    [config.gui, "token"],
    [config.pi, "tavilyKey"],
    [config.pi, "aliyunKey"],
  ] as Array<[any, string]>)
    if (
      object &&
      typeof object[key] === "string" &&
      object[key].startsWith("credential:")
    )
      object[key] = store.get(object[key]);
  return config;
}
