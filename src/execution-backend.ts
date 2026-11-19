import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  statSync,
  copyFileSync,
  renameSync,
} from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AppDatabase } from "./database.ts";
import type { ProcessLaunch, RunOptions } from "./runner.ts";
import { canonicalPath, within } from "./policy.ts";
import { protectedMounts } from "./runtime-mounts.ts";
import { RuntimeImage } from "./runtime-image.ts";

export interface BackendCapabilities {
  id: string;
  available: boolean;
  fileIsolation: boolean;
  networkIsolation: boolean;
  processIsolation: boolean;
  platform: string;
  reason?: string;
}
export interface DockerRuntimeConfig {
  image?: string;
  memory?: string;
  cpus?: number;
  network?: "none" | "restricted" | "bridge";
  allowedDomains?: string[];
}
const controllerBoot = randomUUID();
export function dockerCommand(
  args: string[],
  input?: string,
  timeoutMs = 30000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, {
      windowsHide: true,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "",
      size = 0;
    let failure: Error | undefined;
    const stdoutDecoder = new StringDecoder("utf8"),
      stderrDecoder = new StringDecoder("utf8");
    const timer = setTimeout(() => {
      failure = new Error("Docker 控制请求超时");
      child.kill();
    }, timeoutMs);
    child.stdout!.on("data", (chunk) => {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) {
        failure = new Error("Docker 控制响应超限");
        child.kill();
      } else stdout += stdoutDecoder.write(chunk);
    });
    child.stderr!.on("data", (chunk) => {
      stderr = (stderr + stderrDecoder.write(chunk)).slice(-8000);
    });
    child.on("error", (error) => {
      failure = error;
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      stdout += stdoutDecoder.end();
      stderr = (stderr + stderrDecoder.end()).slice(-8000);
      failure ? reject(failure) : resolve({ code: code ?? -1, stdout, stderr });
    });
    if (input !== undefined) child.stdin!.end(input);
  });
}
export class DockerRuntimeBackend {
  readonly config: DockerRuntimeConfig;
  private readonly db: AppDatabase;
  private readonly root: string;
  private readonly gateway: () => Promise<{
    port: number;
    secret: string;
    registry: (baseUrl: string) => unknown;
  }>;
  private readonly label: string;
  readonly runtimeImage: RuntimeImage;
  private recovery?: Promise<void>;
  constructor(
    db: AppDatabase,
    root: string,
    config: DockerRuntimeConfig,
    gateway: () => Promise<{
      port: number;
      secret: string;
      registry: (baseUrl: string) => unknown;
    }>,
  ) {
    this.db = db;
    this.root = canonicalPath(root);
    this.config = config;
    this.gateway = gateway;
    this.label = createHash("sha256")
      .update(this.root.toLowerCase())
      .digest("hex")
      .slice(0, 12);
    this.runtimeImage = new RuntimeImage(this.root);
    db.sql.exec(
      "CREATE TABLE IF NOT EXISTS runtime_instances(id TEXT PRIMARY KEY,run_id TEXT,status TEXT NOT NULL,backend TEXT NOT NULL,policy TEXT NOT NULL,resources TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL)",
    );
  }
  async capabilities(): Promise<BackendCapabilities> {
    try {
      const result = await dockerCommand(
        ["info", "--format", "{{.OSType}}"],
        undefined,
        10000,
      );
      return {
        id: "docker",
        available: result.code === 0 && result.stdout.trim() === "linux",
        fileIsolation: true,
        networkIsolation: true,
        processIsolation: true,
        platform: result.stdout.trim(),
        ...(result.code ? { reason: "Docker Linux 引擎不可用" } : {}),
      };
    } catch {
      return {
        id: "docker",
        available: false,
        fileIsolation: true,
        networkIsolation: true,
        processIsolation: true,
        platform: "linux",
        reason: "无法连接 Docker 引擎",
      };
    }
  }
  async prepare(
    launch: ProcessLaunch,
    options: RunOptions,
  ): Promise<ProcessLaunch> {
    await (this.recovery ??= this.recover());
    options.signal?.throwIfAborted();
    if (!(await this.capabilities()).available)
      throw new Error("所需 Docker Linux 隔离后端不可用，未回退到宿主执行");
    const image = await this.runtimeImage.ensure(options.signal);
    const project = canonicalPath(options.env?.PI_PROJECT_ROOT ?? launch.cwd);
    if (!statSync(project).isDirectory()) throw new Error("执行项目目录无效");
    const id = "pa-" + this.label + "-" + randomUUID().slice(0, 12),
      network = id + "-net",
      proxy = id + "-proxy",
      scratch = path.join(this.root, "data", "runtime", id),
      state = path.join(scratch, "state"),
      configDir = path.join(scratch, "config");
    for (const directory of [
      state,
      configDir,
      path.join(state, "agent"),
      path.join(state, "home"),
      path.join(state, "tmp"),
    ])
      mkdirSync(directory, { recursive: true });
    const readOnly =
      options.env?.PI_RUN_MODE === "research" ||
      ["reviewer", "summary", "maintenance"].includes(
        options.env?.PI_RUN_ROLE ?? "",
      );
    const gateway = await this.gateway(),
      registry = gateway.registry("http://pa-runtime-proxy:3210");
    writeFileSync(
      path.join(configDir, "models.json"),
      JSON.stringify(registry),
      { mode: 0o600 },
    );
    const resources = {
      container: id,
      proxy,
      network,
      project,
      scratch,
      controllerBoot,
    };
    const now = new Date().toISOString();
    this.db.sql
      .prepare(
        "INSERT INTO runtime_instances VALUES(?,?,'preparing','docker',?,?,?,?)",
      )
      .run(
        id,
        options.runId ?? null,
        JSON.stringify({
          readOnly,
          network: this.config.network ?? "none",
          project,
        }),
        JSON.stringify(resources),
        now,
        now,
      );
    let cleanupWork: Promise<void> | undefined;
    const cleanup = () =>
      (cleanupWork ??= (async () => {
        let confirmed = true;
        for (const name of [id, proxy]) {
          const inspect = await dockerCommand(["inspect", name]).catch(
            () => undefined,
          );
          if (inspect?.code === 0) {
            const record = JSON.parse(inspect.stdout)[0];
            if (record.Config?.Labels?.["pa.project"] !== this.label) {
              confirmed = false;
              continue;
            }
            const result = await dockerCommand(["rm", "-f", name]).catch(
              () => undefined,
            );
            if (result?.code !== 0) confirmed = false;
          }
        }
        const remove = await dockerCommand(["network", "rm", network]).catch(
          () => undefined,
        );
        if (remove?.code !== 0) {
          const remaining = await dockerCommand([
            "network",
            "inspect",
            network,
          ]).catch(() => undefined);
          if (remaining?.code === 0) confirmed = false;
        }
        this.db.sql
          .prepare(
            "UPDATE runtime_instances SET status=?,updated_at=? WHERE id=?",
          )
          .run(
            confirmed ? "cleaned" : "cleanup_unknown",
            new Date().toISOString(),
            id,
          );
        if (!confirmed)
          throw new Error("隔离资源清理尚未确认，保留运行记录待核对");
      })());
    try {
      const created = await dockerCommand([
        "network",
        "create",
        "--internal",
        "--label",
        "pa.project=" + this.label,
        network,
      ]);
      if (created.code) throw new Error("无法创建隔离网络");
      const proxyArgs = [
        "create",
        "--name",
        proxy,
        "--label",
        "pa.project=" + this.label,
        "--network",
        network,
        "--network-alias",
        "pa-runtime-proxy",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--user",
        "65534:65534",
        "--pids-limit",
        "64",
        "--memory",
        "128m",
        "--add-host",
        "host.docker.internal:host-gateway",
        "--env",
        "PA_GATEWAY_PORT=" + gateway.port,
        "--env",
        "PA_BRIDGE_SECRET=" + gateway.secret,
        image,
        "node",
        "/app/src/runtime-bridge.mjs",
      ];
      const proxyCreated = await dockerCommand(proxyArgs);
      if (proxyCreated.code) throw new Error("无法准备受限能力通道");
      const connected = await dockerCommand([
        "network",
        "connect",
        "bridge",
        proxy,
      ]);
      if (connected.code) throw new Error("受限能力通道不能连接主服务");
      if ((await dockerCommand(["start", proxy])).code)
        throw new Error("受限能力通道未启动");
      const mounts = [
        "--mount",
        `type=bind,source=${project},target=/project${readOnly ? ",readonly" : ""}`,
        "--mount",
        `type=bind,source=${state},target=/state`,
        "--mount",
        `type=bind,source=${path.join(configDir, "models.json")},target=/state/agent/models.json,readonly`,
        ...protectedMounts(project, this.root, scratch),
      ];
      const sessionCopy = path.join(state, "session.jsonl");
      const sourceHash = () =>
        options.sessionFile && existsSync(options.sessionFile)
          ? createHash("sha256")
              .update(readFileSync(options.sessionFile))
              .digest("hex")
          : "missing";
      let expectedSessionHash = sourceHash();
      if (options.sessionFile && existsSync(options.sessionFile))
        copyFileSync(options.sessionFile, sessionCopy);
      const commit = async () => {
        if (!options.sessionFile || !existsSync(sessionCopy)) return;
        if (sourceHash() !== expectedSessionHash)
          throw new Error(
            "原生会话已在其他位置更新，本轮快照保留在隔离运行目录",
          );
        const content = readFileSync(sessionCopy, "utf8");
        for (const line of content.split(/\r?\n/).filter(Boolean))
          JSON.parse(line);
        mkdirSync(path.dirname(options.sessionFile), { recursive: true });
        const temporary = options.sessionFile + ".tmp-" + id;
        writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
        renameSync(temporary, options.sessionFile);
        expectedSessionHash = sourceHash();
      };
      const mapArgument = (
        argument: string,
        index: number,
        args: string[],
      ): string => {
        if (
          argument.startsWith("@") &&
          (options.attachPaths ?? []).includes(argument.slice(1))
        ) {
          const source = canonicalPath(argument.slice(1));
          if (
            !statSync(source).isFile() ||
            statSync(source).size > 20 * 1024 * 1024
          )
            throw new Error("附件类型或大小已变化");
          const target = "/attachments/" + index + "-" + path.basename(source);
          mounts.push(
            "--mount",
            `type=bind,source=${source},target=${target},readonly`,
          );
          return "@" + target;
        }
        if (args[index - 1] === "--session-dir") return "/state/fork";
        if (args[index - 1] === "--session") return "/state/session.jsonl";
        if (args[index - 1] === "--fork") {
          if (!existsSync(argument) || !within(this.root, argument))
            throw new Error("摘要源不属于受管会话");
          mounts.push(
            "--mount",
            `type=bind,source=${argument},target=/source-session.jsonl,readonly`,
          );
          return "/source-session.jsonl";
        }
        if (withinLiteral(this.root, argument))
          return (
            "/app/" +
            path.relative(this.root, argument).split(path.sep).join("/")
          );
        return argument;
      };
      const args = launch.args.map(mapArgument);
      if (!args.some((argument) => argument.startsWith("/app/node_modules/")))
        throw new Error("执行器未适配当前受控应用映射");
      const environment = {
        ...launch.env,
        HOME: "/state/home",
        TMPDIR: "/state/tmp",
        PI_CODING_AGENT_DIR: "/state/agent",
        PI_API_URL: "http://pa-runtime-proxy:3210",
        PI_PROJECT_ROOT: "/project",
        PI_CONTROL_ROOT: "/app",
      };
      const entries = Object.entries(environment).filter(
        ([key]) =>
          key.startsWith("PI_") || ["HOME", "TMPDIR", "TZ"].includes(key),
      );
      const create = [
        "create",
        "-i",
        "--name",
        id,
        "--label",
        "pa.project=" + this.label,
        "--network",
        network,
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--pids-limit",
        "256",
        "--memory",
        this.config.memory ?? "2g",
        "--cpus",
        String(this.config.cpus ?? 2),
        "--user",
        "65534:65534",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=256m",
        ...mounts,
        "--workdir",
        "/project",
        ...entries.flatMap(([key, value]) => ["--env", key + "=" + value]),
        image,
        "node",
        ...args,
      ];
      const result = await dockerCommand(create);
      if (result.code) throw new Error("无法准备隔离模型进程");
      const inspected = await dockerCommand(["inspect", id]);
      if (inspected.code) throw new Error("无法核验实际隔离策略");
      const actual = JSON.parse(inspected.stdout)[0];
      if (
        !actual.HostConfig.ReadonlyRootfs ||
        actual.HostConfig.Privileged ||
        !actual.HostConfig.CapDrop?.includes("ALL") ||
        actual.Config.User !== "65534:65534"
      )
        throw new Error("隔离策略未生效");
      this.db.sql
        .prepare(
          "UPDATE runtime_instances SET status='running',policy=?,updated_at=? WHERE id=?",
        )
        .run(
          JSON.stringify({
            readOnly,
            network: this.config.network ?? "none",
            actual: {
              rootReadOnly: actual.HostConfig.ReadonlyRootfs,
              user: actual.Config.User,
              capDrop: actual.HostConfig.CapDrop,
              mounts: actual.Mounts.map((mount: any) => ({
                destination: mount.Destination,
                rw: mount.RW,
              })),
            },
          }),
          new Date().toISOString(),
          id,
        );
      options.signal?.throwIfAborted();
      return {
        command: "docker",
        args: ["start", "-ai", id],
        cwd: this.root,
        env: runtimeEnvironment(),
        backend: "docker",
        cleanup,
        commit,
        validate: async () => sourceHash() === expectedSessionHash,
        stop: async () => {
          await dockerCommand(["rm", "-f", id]);
        },
        mapEnv: (env) => {
          if (env.PI_RUN_ID)
            this.db.sql
              .prepare(
                "UPDATE runtime_instances SET run_id=?,updated_at=? WHERE id=?",
              )
              .run(env.PI_RUN_ID, new Date().toISOString(), id);
          return {
            ...env,
            PI_PROJECT_ROOT: "/project",
            PI_CONTROL_ROOT: "/app",
            PI_API_URL: "http://pa-runtime-proxy:3210",
          };
        },
      };
    } catch (error) {
      await cleanup().catch(() => {});
      throw error;
    }
  }
  instances(): any[] {
    return this.db.sql
      .prepare(
        "SELECT * FROM runtime_instances ORDER BY created_at DESC LIMIT 100",
      )
      .all()
      .map((row) => ({
        ...row,
        policy: JSON.parse(String(row.policy)),
        resources: JSON.parse(String(row.resources)),
      }));
  }
  async recover(): Promise<void> {
    for (const instance of this.instances())
      if (
        instance.status !== "cleaned" &&
        instance.resources.controllerBoot !== controllerBoot
      ) {
        let confirmed = true;
        for (const name of [
          instance.resources.container,
          instance.resources.proxy,
        ]) {
          const inspected = await dockerCommand(["inspect", name]).catch(
            () => undefined,
          );
          if (!inspected) {
            confirmed = false;
            continue;
          }
          if (inspected.code === 0) {
            const actual = JSON.parse(inspected.stdout)[0];
            if (actual.Config?.Labels?.["pa.project"] !== this.label) {
              confirmed = false;
              continue;
            }
            if ((await dockerCommand(["rm", "-f", name])).code)
              confirmed = false;
          }
        }
        const network = await dockerCommand([
          "network",
          "inspect",
          instance.resources.network,
        ]).catch(() => undefined);
        if (network?.code === 0) {
          const actual = JSON.parse(network.stdout)[0];
          if (
            actual.Labels?.["pa.project"] !== this.label ||
            (await dockerCommand(["network", "rm", instance.resources.network]))
              .code
          )
            confirmed = false;
        } else if (!network) confirmed = false;
        this.db.sql
          .prepare(
            "UPDATE runtime_instances SET status=?,updated_at=? WHERE id=?",
          )
          .run(
            confirmed ? "cleaned" : "cleanup_unknown",
            new Date().toISOString(),
            instance.id,
          );
        if (!confirmed)
          throw new Error("上次隔离资源状态尚未核对，未启动新的执行进程");
      }
  }
}
function withinLiteral(root: string, value: string): boolean {
  if (!path.isAbsolute(value)) return false;
  const relative = path.relative(root, value);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}
function runtimeEnvironment(): Record<string, string> {
  return Object.fromEntries(
    [
      "PATH",
      "Path",
      "PATHEXT",
      "SystemRoot",
      "WINDIR",
      "COMSPEC",
      "TEMP",
      "TMP",
      "DOCKER_HOST",
      "DOCKER_CONTEXT",
    ]
      .filter((key) => process.env[key] !== undefined)
      .map((key) => [key, process.env[key]!]),
  );
}
