import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";

/** Create a local configuration once, preserving all operator-provided settings. */
export function ensureConfiguration(root: string): string {
  const file = path.join(root, "config.json");
  if (existsSync(file)) return file;
  const config = JSON.parse(
    readFileSync(path.join(root, "config.example.json"), "utf8"),
  );
  const cli = path.join(
    root,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "bundle",
    "cli.js",
  );
  const node = path.join(
    root,
    "node_modules",
    "node",
    "bin",
    process.platform === "win32" ? "node.exe" : "node",
  );
  config.gui = {
    ...config.gui,
    host: "127.0.0.1",
    token: randomBytes(32).toString("base64url"),
  };
  config.pi.tavilyKey = "";
  config.pi.aliyunKey = "";
  config.pi.aliyunBaseUrl = "";
  delete config.telegram;
  delete config.notion;
  if (existsSync(cli)) {
    config.pi.command = existsSync(node) ? node : process.execPath;
    config.pi.args = [cli, "--approve"];
    config.pi.transport = "rpc";
  }
  try {
    writeFileSync(file, JSON.stringify(config, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return file;
}
