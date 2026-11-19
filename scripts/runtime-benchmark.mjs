import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { PiRunner } from "../src/runner.ts";
import { ManagedRunner } from "../src/rpc-pool.ts";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  scratch = mkdtempSync(path.join(tmpdir(), "pa-benchmark-")),
  agent = path.join(scratch, "agent");
mkdirSync(agent);
const server = createServer(async (req, res) => {
  for await (const _ of req) {
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const value of [
    {
      id: "fixture",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "benchmark ok" },
          finish_reason: null,
        },
      ],
    },
    {
      id: "fixture",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
    },
  ])
    res.write("data: " + JSON.stringify(value) + "\n\n");
  res.end("data: [DONE]\n\n");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
writeFileSync(
  path.join(agent, "models.json"),
  JSON.stringify({
    providers: {
      fixture: {
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        api: "openai-completions",
        apiKey: "synthetic-benchmark-only",
        models: [{ id: "test", contextWindow: 128000, maxTokens: 512 }],
      },
    },
  }),
);
const options = {
  command: process.execPath,
  args: [
    path.join(
      root,
      "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    ),
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--extension",
    path.join(root, "workspace/.pi/extensions/runtime-tools.ts"),
  ],
  thinking: "",
  inheritEnv: false,
  env: {
    PI_LOCAL_SERVICES: "1",
    PI_CODING_AGENT_DIR: agent,
    PI_RUN_MODE: "research",
    PI_PROJECT_ROOT: scratch,
    PI_RUN_ROLE: "assistant",
  },
  cwd: scratch,
  maxConcurrent: 1,
  timeoutMs: 20000,
};
const json = new PiRunner({ ...options, transport: "json" }),
  rpc = new ManagedRunner({
    ...options,
    transport: "rpc",
    persistent: true,
    idleMs: 100,
  });
try {
  const report = {
    measuredAt: new Date().toISOString(),
    node: process.version,
    pi: "1.5.2",
    platform: process.platform,
    model: "local synthetic SSE; no external account or billing",
    json: [],
    rpc: [],
    workingSetBytes: null,
    idleReclaimed: false,
  };
  for (let i = 0; i < 3; i++) {
    const result = await json.run("benchmark", {
      runId: "json-" + i,
      userId: "benchmark",
      model: "fixture/test",
      sessionFile: path.join(scratch, "json-" + i + ".jsonl"),
    });
    if (!result.ok) throw new Error(result.error);
    report.json.push({
      durationMs: result.durationMs,
      firstTextMs: result.metrics?.firstTextMs,
      tokens: result.usage?.tokens,
    });
  }
  for (let i = 0; i < 3; i++) {
    const result = await rpc.run("benchmark", {
      runId: "rpc-" + i,
      userId: "benchmark",
      model: "fixture/test",
      sessionFile: path.join(scratch, "rpc.jsonl"),
      env: {
        PI_RUN_ID: "rpc-" + i,
        PI_RUN_TOKEN: "synthetic-run-" + i,
        PI_RUN_MODE: "research",
        PI_RUN_ROLE: "assistant",
        PI_PROJECT_ROOT: scratch,
      },
    });
    if (!result.ok) throw new Error(result.error);
    report.rpc.push({
      durationMs: result.durationMs,
      firstTextMs: result.metrics?.firstTextMs,
      tokens: result.usage?.tokens,
    });
  }
  const pid = rpc.snapshot().processes[0]?.pid;
  if (process.platform === "win32" && pid) {
    const measured = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-Process -Id ${Number(pid)}).WorkingSet64`,
      ],
      { encoding: "utf8", windowsHide: true, timeout: 10000 },
    );
    report.workingSetBytes = Number(measured.stdout.trim()) || null;
  }
  await delay(5300);
  report.idleReclaimed = rpc.snapshot().processes.length === 0;
  if (!report.idleReclaimed)
    throw new Error("RPC idle process was not reclaimed");
  mkdirSync(path.join(root, "docs/benchmarks"), { recursive: true });
  writeFileSync(
    path.join(root, "docs/benchmarks/runtime-local.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(JSON.stringify(report, null, 2));
} finally {
  await rpc.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  if (!scratch.startsWith(path.resolve(tmpdir()) + path.sep))
    throw new Error("temporary path escaped");
  rmSync(scratch, { recursive: true, force: true });
}
