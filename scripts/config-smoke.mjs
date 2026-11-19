import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
const root = mkdtempSync(path.join(tmpdir(), "pi-config-smoke-")),
  file = path.join(root, "config.json");
try {
  writeFileSync(
    file,
    JSON.stringify({
      agent: { userId: "synthetic" },
      gui: { host: "127.0.0.1", token: "synthetic-owner" },
      pi: { command: "node", args: [], thinking: "off" },
      telegram: { enabled: true, token: "credential:retired-not-resolved" },
      notion: { dataSourceId: "retired" },
      delegations: { worker: "kimi", qqBridgeDir: "retired" },
    }),
  );
  const config = loadConfig(file);
  assert(!Object.hasOwn(config, "telegram"));
  assert(!Object.hasOwn(config, "notion"));
  assert.equal(config.delegations.worker, "pi");
  assert(!Object.hasOwn(config.delegations, "qqBridgeDir"));
  assert.equal(config.gui.token, "synthetic-owner");
  console.log(
    "PASS old config imports preserve the owner while ignoring retired integrations and credentials",
  );
} finally {
  assert(root.startsWith(path.resolve(tmpdir()) + path.sep));
  rmSync(root, { recursive: true, force: true });
}
