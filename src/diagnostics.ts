import { execFile } from "node:child_process";
import net from "node:net";

export interface DiagnosticsCheck {
  ok: boolean;
  label: string;
  detail: string;
  hint?: string;
}

export interface HealthDiagnosticsReport {
  ok: boolean;
  checkedAt: string;
  checks: {
    server: DiagnosticsCheck & { uptimeSec: number };
    docker: DiagnosticsCheck & { platform?: string };
    proxy: DiagnosticsCheck & { configured: boolean; url?: string };
    telegram: DiagnosticsCheck & { enabled: boolean; mode?: string; projectCount: number };
    embedding: DiagnosticsCheck & { model: string };
  };
  hints: string[];
}

export interface DiagnosticsDeps {
  startedAtMs?: number;
  proxyUrl?: string;
  telegramEnabled?: boolean;
  telegramMode?: string;
  telegramProjectCount?: number;
  telegramLastError?: () => string | undefined;
  embeddingReady?: () => boolean;
  embeddingModel?: string;
  checkDocker?: () => Promise<{ ok: boolean; platform?: string; detail: string; hint?: string }>;
  checkTcp?: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
}

/**
 * Probes TCP reachability for a local proxy endpoint without sending HTTP traffic.
 */
export function probeTcpPort(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/**
 * Checks whether Docker Desktop's Linux engine is currently reachable.
 */
export function probeDockerLinux(timeoutMs = 3000): Promise<{
  ok: boolean;
  platform?: string;
  detail: string;
  hint?: string;
}> {
  return new Promise((resolve) => {
    execFile(
      "docker",
      ["info", "--format", "{{.OSType}}"],
      { timeout: timeoutMs, windowsHide: true },
      (error, stdout) => {
        if (error) {
          resolve({
            ok: false,
            detail: "Docker 引擎未响应或未启动",
            hint: "轻量记忆对话与早报仍可正常使用；如需执行代码/文件工具，请先启动 Docker Desktop。",
          });
          return;
        }
        const osType = String(stdout ?? "").trim();
        if (osType === "linux") {
          resolve({
            ok: true,
            platform: "Docker Desktop Linux",
            detail: "Linux 容器引擎就绪",
          });
        } else {
          resolve({
            ok: false,
            platform: osType || undefined,
            detail: `当前 Docker OS 类型为 ${osType || "unknown"}，需要 linux`,
            hint: "请在 Docker Desktop 中切换至 Linux 容器模式。",
          });
        }
      },
    );
  });
}

/**
 * Collects live health diagnostics across server, Docker, proxy, Telegram bridge, and embeddings.
 */
export async function collectHealthDiagnostics(
  deps: DiagnosticsDeps,
): Promise<HealthDiagnosticsReport> {
  const uptimeSec = Math.max(0, Math.round((Date.now() - (deps.startedAtMs ?? Date.now())) / 1000));
  const dockerResult = deps.checkDocker
    ? await deps.checkDocker()
    : await probeDockerLinux();

  let proxyCheck: HealthDiagnosticsReport["checks"]["proxy"];
  if (!deps.proxyUrl) {
    proxyCheck = {
      ok: true,
      configured: false,
      label: "本机代理",
      detail: "未配置代理（直连）",
    };
  } else {
    try {
      const parsed = new URL(deps.proxyUrl);
      const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
      const host = parsed.hostname || "127.0.0.1";
      const reachable = deps.checkTcp
        ? await deps.checkTcp(host, port, 1500)
        : await probeTcpPort(host, port, 1500);
      proxyCheck = reachable
        ? {
            ok: true,
            configured: true,
            url: deps.proxyUrl,
            label: "本机代理",
            detail: `${host}:${port} 端口可达`,
          }
        : {
            ok: false,
            configured: true,
            url: deps.proxyUrl,
            label: "本机代理",
            detail: `无法连接 ${host}:${port}`,
            hint: `请检查 Clash/代理软件实际监听端口是否仍为 ${port}，并在 config.json 中同步更新 telegramBridge.proxyUrl。`,
          };
    } catch {
      proxyCheck = {
        ok: false,
        configured: true,
        url: deps.proxyUrl,
        label: "本机代理",
        detail: "代理地址格式无效",
        hint: "请检查 telegramBridge.proxyUrl 格式（如 http://127.0.0.1:7897）。",
      };
    }
  }

  const tgEnabled = Boolean(deps.telegramEnabled);
  const tgErr = deps.telegramLastError?.();
  const telegramCheck: HealthDiagnosticsReport["checks"]["telegram"] = !tgEnabled
    ? {
        ok: true,
        enabled: false,
        projectCount: deps.telegramProjectCount ?? 0,
        label: "Telegram 桥接",
        detail: "未启用",
      }
    : tgErr
      ? {
          ok: false,
          enabled: true,
          mode: deps.telegramMode,
          projectCount: deps.telegramProjectCount ?? 0,
          label: "Telegram 桥接",
          detail: tgErr,
          hint: "请检查代理连通性、Bot Token 或是否被其他轮询进程占用。",
        }
      : {
          ok: proxyCheck.ok,
          enabled: true,
          mode: deps.telegramMode,
          projectCount: deps.telegramProjectCount ?? 0,
          label: "Telegram 桥接",
          detail: proxyCheck.ok
            ? `已启用（${deps.telegramMode ?? "research"} 模式，${deps.telegramProjectCount ?? 0} 个授权项目）`
            : "已启用，但代理端口不可达",
        };

  const embReady = deps.embeddingReady ? deps.embeddingReady() : true;
  const embModel = deps.embeddingModel ?? "Xenova/bge-small-zh-v1.5";
  const embeddingCheck: HealthDiagnosticsReport["checks"]["embedding"] = {
    ok: embReady,
    model: embModel,
    label: "本地向量模型",
    detail: embReady ? `${embModel} 已就绪` : `${embModel} 缓存未就绪（已降级为关键词检索）`,
    ...(embReady ? {} : { hint: "可运行 npm run models:prepare 准备本地向量模型缓存。" }),
  };

  const serverCheck: HealthDiagnosticsReport["checks"]["server"] = {
    ok: true,
    uptimeSec,
    label: "主服务",
    detail: `在线（已运行 ${uptimeSec}s）`,
  };

  const checks = {
    server: serverCheck,
    docker: {
      ok: dockerResult.ok,
      platform: dockerResult.platform,
      label: "Docker 沙箱",
      detail: dockerResult.detail,
      ...(dockerResult.hint ? { hint: dockerResult.hint } : {}),
    },
    proxy: proxyCheck,
    telegram: telegramCheck,
    embedding: embeddingCheck,
  };

  const hints = Object.values(checks)
    .map((c) => c.hint)
    .filter((h): h is string => Boolean(h));

  return {
    ok: serverCheck.ok && dockerResult.ok && (!tgEnabled || (proxyCheck.ok && telegramCheck.ok)),
    checkedAt: new Date().toISOString(),
    checks,
    hints,
  };
}
