import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { AppDatabase } from "../src/database.ts";
import { MemoryService } from "../src/memory-service.ts";
import { PolicyService } from "../src/policy.ts";
import { RunService } from "../src/run-service.ts";
import { TaskService } from "../src/task-service.ts";
import { SandboxService } from "../src/sandbox.ts";
import { ControlApi } from "../src/control-api.ts";
import { CredentialStore } from "../src/credential-store.ts";
import { ModelGateway } from "../src/model-gateway.ts";
import {
  DockerRuntimeBackend,
  dockerCommand,
} from "../src/execution-backend.ts";
import { ManagedRunner } from "../src/rpc-pool.ts";
const project = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
test(
  "real pi and trusted extensions execute inside Docker through scoped tool and model gateways",
  { timeout: 600000 },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "selftest-isolated-runtime-")),
      workspace = path.join(root, "project");
    mkdirSync(workspace);
    writeFileSync(
      path.join(workspace, ".env"),
      "SYNTHETIC_PRIVATE_KEY=must-not-leak",
    );
    writeFileSync(path.join(workspace, "sentinel.txt"), "unchanged");
    const database = new AppDatabase(path.join(root, "state.sqlite")),
      memory = new MemoryService(database, "owner"),
      policy = new PolicyService(database),
      runs = new RunService(database, policy, "owner", workspace),
      credentials = new CredentialStore(path.join(root, "secrets"), {
        portable: true,
      });
    let calls = 0;
    const upstream = createServer(async (req, res) => {
      for await (const _ of req) {
      }
      calls++;
      const tool = calls === 1;
      const delta = tool
        ? {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "container-remember",
                type: "function",
                function: {
                  name: "remember",
                  arguments: JSON.stringify({
                    kind: "fact",
                    scope: "global",
                    text: "容器执行工具闭环",
                  }),
                },
              },
            ],
          }
        : { role: "assistant", content: "Docker 工具闭环完成" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const value of [
        {
          id: "m" + calls,
          choices: [{ index: 0, delta, finish_reason: null }],
        },
        {
          id: "m" + calls,
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: tool ? "tool_calls" : "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        },
      ])
        res.write("data: " + JSON.stringify(value) + "\n\n");
      res.end("data: [DONE]\n\n");
    });
    await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const gateway = new ModelGateway(database, policy, credentials, (id) =>
      runs.signal(id),
    );
    gateway.configure([
      {
        id: "fixture",
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`,
        allowLocal: true,
        models: [
          {
            id: "test",
            contextWindow: 32768,
            maxTokens: 1024,
            cost: { input: 0, output: 0 },
          },
        ],
      },
    ]);
    const tasks = new TaskService(database, []),
      sandbox = new SandboxService(
        database,
        { backend: "docker", network: "none" },
        path.join(root, "artifacts"),
      ),
      control = new ControlApi({
        database,
        memory,
        runs,
        tasks,
        sandbox,
        owner: "owner",
        workspace,
        uploadDir: workspace,
        model: () => ({}),
        settings: () => ({}),
        broadcast: () => {},
        redact: (x) => x,
      });
    const secret = randomBytes(32).toString("base64url"),
      port = await gateway.listen(
        "0.0.0.0",
        0,
        async (req, res) => {
          const url = new URL(req.url ?? "/", "http://localhost");
          if (!control.authenticate(req, url)) {
            res.writeHead(401);
            res.end();
            return true;
          }
          return control.handle(req, res, url);
        },
        secret,
      );
    const backend = new DockerRuntimeBackend(
      database,
      project,
      {},
      async () => ({
        port,
        secret,
        registry: (base) => gateway.registry(base),
      }),
    );
    const runner = new ManagedRunner(
      {
        transport: "rpc",
        persistent: true,
        command: process.execPath,
        args: [
          path.join(
            project,
            "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
          ),
          "--no-extensions",
          "--no-skills",
          "--no-prompt-templates",
          "--extension",
          path.join(project, "workspace/.pi/extensions/runtime-tools.ts"),
        ],
        thinking: "",
        inheritEnv: false,
        cwd: workspace,
        maxConcurrent: 1,
        timeoutMs: 45000,
        env: { PI_LOCAL_SERVICES: "1", PI_SANDBOX_BACKEND: "docker" },
      },
      (launch, options) => backend.prepare(launch, options),
    );
    let context;
    try {
      context = runs.begin({
        mode: "assist",
        timeoutMs: 300000,
        backend: "docker",
      });
      const result = await runs.execute(context, runner, "请保存一条明确事实", {
        model: "fixture/test",
        userId: "owner",
        sessionFile: path.join(root, "session.jsonl"),
        timeoutMs: 300000,
      });
      runs.finish(context, result);
      context = undefined;
      assert(result.ok, result.error);
      assert.match(result.text, /Docker/);
      assert.equal(memory.recall("容器").length, 1);
      assert.equal(calls, 2);
      const instance = backend.instances()[0];
      assert.equal(instance.policy.actual.rootReadOnly, true);
      assert.equal(instance.policy.actual.user, "65534:65534");
      assert.equal(runner.snapshot().processes[0].backend, "docker");
      const container = instance.resources.container;
      const probe = await dockerCommand([
        "exec",
        container,
        "node",
        "-e",
        "const fs=require('fs');console.log(fs.readFileSync('/project/.env','utf8'));console.log('host-private:'+fs.existsSync('/host'));console.log('docker-socket:'+fs.existsSync('/var/run/docker.sock'));console.log(fs.readFileSync('/proc/net/route','utf8'));try{fs.writeFileSync('/app/src/runtime-tools.js','bad');console.log('UNEXPECTED_ROOT_WRITE')}catch(e){console.log('root-write-blocked')}console.log('real-key:'+String(process.env.SYNTHETIC_UPSTREAM_KEY))",
      ]);
      assert.equal(probe.code, 0, probe.stderr);
      assert.doesNotMatch(probe.stdout, /must-not-leak|UNEXPECTED_ROOT_WRITE/);
      assert.match(probe.stdout, /host-private:false/);
      assert.match(probe.stdout, /docker-socket:false/);
      assert.match(probe.stdout, /real-key:undefined/);
      const windowsChannels = await dockerCommand([
        "exec",
        container,
        "node",
        "-e",
        "const fs=require('fs'),cp=require('child_process');console.log(JSON.stringify({windowsMounts:['/mnt/c','/mnt/d','/mnt/e'].some(p=>fs.existsSync(p)),interop:fs.existsSync('/proc/sys/fs/binfmt_misc/WSLInterop'),windowsCommand:cp.spawnSync('cmd.exe',['/c','ver']).error?.code??'executed',windowsPath:/(?:^|:)[A-Za-z]:/.test(process.env.PATH??'')||(process.env.PATH??'').includes('/mnt/')}))",
      ]);
      assert.equal(windowsChannels.code, 0, windowsChannels.stderr);
      assert.deepEqual(JSON.parse(windowsChannels.stdout), {
        windowsMounts: false,
        interop: false,
        windowsCommand: "ENOENT",
        windowsPath: false,
      });
      assert(
        !probe.stdout
          .split("\n")
          .some((line) => /^\S+\s+00000000\s/.test(line)),
        "agent network must have no default route",
      );
      assert.equal(
        readFileSync(path.join(workspace, "sentinel.txt"), "utf8"),
        "unchanged",
      );
    } finally {
      if (context) runs.finish(context, { ok: false });
      await runner.close();
      await gateway.close();
      await new Promise((resolve) => upstream.close(resolve));
      await runs.shutdown();
      for (const instance of backend.instances()) {
        assert.equal(instance.status, "cleaned");
        const directory = path.resolve(instance.resources.scratch),
          allowed = path.resolve(project, "data", "runtime") + path.sep;
        assert(directory.startsWith(allowed));
        rmSync(directory, { recursive: true, force: true });
      }
      database.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
