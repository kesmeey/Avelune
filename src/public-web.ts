import dns from "node:dns/promises";
import {
  request as httpRequest,
  type RequestOptions,
  type ClientRequest,
  type IncomingMessage,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import {
  abortable,
  currentToolSignal,
  toolError,
  withToolScope,
} from "./tool-http.ts";

const privateV4 = new BlockList();
for (const [ip, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  privateV4.addSubnet(ip, prefix);
const IP_ECHO_HOSTS = [
  "ipify.org",
  "ip.sb",
  "ipinfo.io",
  "ifconfig.me",
  "ifconfig.co",
  "cip.cc",
  "myip.ipip.net",
  "ip.3322.net",
  "checkip.amazonaws.com",
  "api.my-ip.io",
  "ip-api.com",
  "ip138.com",
  "ipip.net",
  "whatismyip.com",
  "whatismyipaddress.com",
  "icanhazip.com",
  "ident.me",
];
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !privateV4.check(address);
  if (family !== 6 || address.includes("%")) return false;
  const normalized = new URL(`http://[${address}]/`).hostname
    .slice(1, -1)
    .toLowerCase();
  if (normalized.startsWith("::ffff:")) {
    const words = normalized
      .slice(7)
      .split(":")
      .map((word) => Number.parseInt(word, 16));
    return (
      words.length === 2 &&
      isPublicAddress(
        [words[0] >> 8, words[0] & 255, words[1] >> 8, words[1] & 255].join(
          ".",
        ),
      )
    );
  }
  const [first, second] = normalized
    .split(":")
    .map((word) => Number.parseInt(word || "0", 16));
  return (
    (first & 0xe000) === 0x2000 &&
    first !== 0x2002 &&
    first !== 0x3fff &&
    !(first === 0x2001 && [0, 2, 0xdb8].includes(second))
  );
}

export function publicWebUrl(input: string | URL): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw toolError("validation", "INVALID_URL", "无效的网页 URL。");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    (url.port && url.port !== "80" && url.port !== "443")
  )
    throw toolError(
      "permission",
      "URL_POLICY",
      "只支持公网 HTTP(S) 的 80/443 端口。",
    );
  if (url.username || url.password)
    throw toolError(
      "permission",
      "URL_CREDENTIALS",
      "网页链接不能包含账号或密码。",
    );
  const host = url.hostname
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.$/, "");
  if (
    !host ||
    host === "localhost" ||
    /\.(?:localhost|local|internal|lan)$/.test(host) ||
    IP_ECHO_HOSTS.some((name) => host === name || host.endsWith("." + name))
  ) {
    throw toolError(
      "permission",
      "HOST_BLOCKED",
      "不允许读取内网地址或 IP 回显服务。",
    );
  }
  if (isIP(host) && !isPublicAddress(host))
    throw toolError(
      "permission",
      "ADDRESS_BLOCKED",
      "目标地址不是允许访问的公网地址。",
    );
  url.hash = "";
  return url;
}

interface Address {
  address: string;
  family: number;
}
interface WebIO {
  lookup(host: string): Promise<Address[]>;
  request(
    url: URL,
    options: RequestOptions,
    receive: (response: IncomingMessage) => void,
  ): ClientRequest;
}
export interface PublicWebPage {
  url: string;
  contentType: string;
  body: string;
  bytes: number;
}
export interface PublicWebOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowedDomains?: string[];
}

/** Injectable I/O is used by offline tests; address and redirect policy always run. */
export function createPublicWebReader(
  io: WebIO = {
    lookup: (host) => dns.lookup(host, { all: true }),
    request: (url, options, receive) =>
      (url.protocol === "https:" ? httpsRequest : httpRequest)(
        url,
        options,
        receive,
      ),
  },
) {
  return async function readPublicWeb(
    input: string | URL,
    options: PublicWebOptions = {},
  ): Promise<PublicWebPage> {
    return withToolScope(
      "web_read",
      "public-page",
      options.signal ?? currentToolSignal(),
      async () => {
        const signal = currentToolSignal()!;
        const maxBytes = options.maxBytes ?? 3 * 1024 * 1024;
        const maxRedirects = options.maxRedirects ?? 5;
        const seen = new Set<string>();
        let url = publicWebUrl(input);
        for (let hop = 0; hop <= maxRedirects; hop++) {
          signal.throwIfAborted();
          if (seen.has(url.href))
            throw toolError(
              "protocol",
              "REDIRECT_LOOP",
              "网页重定向形成循环。",
            );
          seen.add(url.href);
          const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
          if (
            options.allowedDomains &&
            !options.allowedDomains.some(
              (domain) =>
                host === domain.toLowerCase() ||
                (domain.startsWith("*.") &&
                  host.endsWith(domain.slice(1).toLowerCase()) &&
                  host !== domain.slice(2)),
            )
          )
            throw toolError(
              "permission",
              "DOMAIN_DENIED",
              "域名不属于当前允许的服务范围。",
            );
          let addresses: Address[];
          try {
            addresses = isIP(host)
              ? [{ address: host, family: isIP(host) }]
              : await abortable(io.lookup(host), signal);
          } catch {
            signal.throwIfAborted();
            throw toolError("network", "DNS_FAILED", "网页域名解析失败。");
          }
          if (
            !addresses.length ||
            addresses.some(
              (entry) =>
                !isPublicAddress(entry.address) ||
                isIP(entry.address) !== entry.family,
            )
          )
            throw toolError(
              "permission",
              "DNS_BLOCKED",
              "域名解析结果包含非公网地址，已拒绝访问。",
            );
          const page = await new Promise<PublicWebPage | { location: string }>(
            (resolve, reject) => {
              let response: IncomingMessage | undefined;
              let settled = false;
              const finish = (
                error?: unknown,
                value?: PublicWebPage | { location: string },
              ) => {
                if (settled) return;
                settled = true;
                signal.removeEventListener("abort", cancel);
                if (error) reject(error);
                else resolve(value!);
              };
              const cancel = () => {
                finish(signal.reason);
                response?.destroy();
                child.destroy();
              };
              const fail = () => {
                finish(
                  toolError(
                    "network",
                    "WEB_CONNECTION",
                    "网页连接中断，未能读完正文。",
                    { outcome: "failed", retryable: true },
                  ),
                );
                response?.destroy();
                child.destroy();
              };
              const child = io.request(
                url,
                {
                  method: "GET",
                  agent: false,
                  signal,
                  headers: {
                    "User-Agent": "Mozilla/5.0 PersonalAgent/0.1",
                    Accept:
                      "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5",
                    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
                    "Accept-Encoding": "identity",
                  },
                  // Keep the original hostname for Host/SNI, but use only the already-validated addresses.
                  lookup: (_name, lookupOptions, callback) => {
                    if (typeof lookupOptions === "object" && lookupOptions.all)
                      (callback as Function)(null, addresses);
                    else
                      (callback as Function)(
                        null,
                        addresses[0].address,
                        addresses[0].family,
                      );
                  },
                },
                (incoming) => {
                  response = incoming;
                  incoming.once("error", fail);
                  const status = incoming.statusCode ?? 0;
                  if (REDIRECTS.has(status)) {
                    const location = incoming.headers.location;
                    finish(
                      location
                        ? undefined
                        : toolError(
                            "protocol",
                            "REDIRECT_LOCATION",
                            "网页重定向缺少目标地址。",
                          ),
                      location ? { location } : undefined,
                    );
                    incoming.destroy();
                    return;
                  }
                  const type = String(
                    incoming.headers["content-type"] ?? "",
                  ).toLowerCase();
                  const encoding = String(
                    incoming.headers["content-encoding"] ?? "identity",
                  ).toLowerCase();
                  const problem =
                    status < 200 || status >= 300
                      ? toolError(
                          "upstream",
                          `HTTP_${status}`,
                          "网页返回错误状态，无法读取正文。",
                          { status, outcome: "failed" },
                        )
                      : !/^(?:text\/|application\/(?:json|[^;]+\+json|xml|[^;]+\+xml|xhtml\+xml))/.test(
                            type,
                          )
                        ? toolError(
                            "protocol",
                            "CONTENT_TYPE",
                            "该网页未返回支持的文本内容类型。",
                          )
                        : encoding !== "identity"
                          ? toolError(
                              "protocol",
                              "CONTENT_ENCODING",
                              "网页未按约定返回未压缩文本。",
                            )
                          : Number(incoming.headers["content-length"]) >
                              maxBytes
                            ? toolError(
                                "limit",
                                "PAGE_TOO_LARGE",
                                "网页超过读取大小上限。",
                              )
                            : undefined;
                  if (problem) {
                    finish(problem);
                    incoming.destroy();
                    return;
                  }
                  const chunks: Buffer[] = [];
                  let bytes = 0;
                  incoming.on("data", (chunk: Buffer) => {
                    if (settled) return;
                    bytes += chunk.length;
                    if (bytes > maxBytes) {
                      finish(
                        toolError(
                          "limit",
                          "PAGE_TOO_LARGE",
                          "网页超过读取大小上限。",
                        ),
                      );
                      incoming.destroy();
                      return;
                    }
                    chunks.push(chunk);
                  });
                  incoming.once("aborted", fail);
                  incoming.once("end", () =>
                    finish(undefined, {
                      url: url.href,
                      contentType: type,
                      body: Buffer.concat(chunks, bytes).toString("utf8"),
                      bytes,
                    }),
                  );
                  incoming.once("close", () => {
                    if (!incoming.complete && !settled) fail();
                  });
                },
              );
              child.once("error", () => {
                if (!settled) {
                  if (signal.aborted) cancel();
                  else fail();
                }
              });
              signal.addEventListener("abort", cancel, { once: true });
              if (signal.aborted) cancel();
              else child.end();
            },
          );
          if ("body" in page) return page;
          // Re-apply the entire URL/DNS policy on every redirect, including relative redirects.
          url = publicWebUrl(new URL(page.location, url));
        }
        throw toolError(
          "limit",
          "TOO_MANY_REDIRECTS",
          "网页重定向次数超过上限。",
        );
      },
      options.timeoutMs ?? 20_000,
    );
  };
}
export const readPublicWeb = createPublicWebReader();
