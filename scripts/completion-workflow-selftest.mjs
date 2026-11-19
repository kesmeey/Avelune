import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  cpSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
const project = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
test(
  "real temporary application completes PA → isolated worker → independent reviewer → durable receipt",
  { timeout: 180000 },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "pa-workflow-")),
      workspace = path.join(root, "test-project");
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, ".env"), "SYNTHETIC_PRIVATE_CREDENTIAL");
    for (const name of ["src", "runtime", "workspace/.pi/extensions"])
      cpSync(path.join(project, name), path.join(root, name), {
        recursive: true,
      });
    mkdirSync(path.join(root, "app"));
    cpSync(
      path.join(project, "app/runtime.mjs"),
      path.join(root, "app/runtime.mjs"),
    );
    symlinkSync(
      path.join(project, "node_modules"),
      path.join(root, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ type: "module" }),
    );
    mkdirSync(path.join(root, "public"));
    writeFileSync(
      path.join(root, "public/index.html"),
      "<title>Workflow fixture</title>",
    );
    const observed = [];
    const upstream = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks)),
          all = JSON.stringify(body.messages),
          tools = body.messages.filter(
            (message) => message.role === "tool",
          ).length;
        let tool, text, kind;
        if (all.includes("从用户原始输入提取")) {
          kind = "maintenance";
          text = "[]";
        } else if (all.includes("你正在独立验收")) {
          kind = "reviewer";
          if (!tools)
            tool = {
              name: "bash",
              arguments: JSON.stringify({
                command:
                  "node -e \"const fs=require('fs');if(fs.readFileSync('result.txt','utf8')!=='isolated worker\\n')process.exit(2);console.log('verified')\"",
              }),
            };
          else
            text = JSON.stringify({
              verdict: "passed",
              summary: "实际执行文件内容断言通过",
              checks: ["node 内容断言退出码 0，输出 verified"],
              requiredTestsPassed: true,
              failures: [],
            });
        } else if (all.includes("完成下面已授权任务")) {
          kind = "worker";
          if (!tools)
            tool = {
              name: "write",
              arguments: JSON.stringify({
                path: "/project/result.txt",
                content: "isolated worker\n",
              }),
            };
          else text = "已修改 result.txt，等待独立测试。";
        } else {
          kind = "pa";
          if (!tools)
            tool = {
              name: "agent_dispatch",
              arguments: JSON.stringify({
                task: "创建 result.txt，内容为 isolated worker 并换行。",
                cwd: "/project",
                worker: "pi",
              }),
            };
          else text = "已提交后台任务。";
        }
        observed.push({ kind, tools, body: JSON.stringify(body) });
        res.writeHead(200, { "content-type": "text/event-stream" });
        const delta = tool
          ? {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call-" + observed.length,
                  type: "function",
                  function: tool,
                },
              ],
            }
          : { role: "assistant", content: text };
        for (const value of [
          {
            id: "m" + observed.length,
            choices: [{ index: 0, delta, finish_reason: null }],
          },
          {
            id: "m" + observed.length,
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: tool ? "tool_calls" : "stop",
              },
            ],
            usage: {
              prompt_tokens: 30,
              completion_tokens: 10,
              total_tokens: 40,
            },
          },
        ])
          res.write("data: " + JSON.stringify(value) + "\n\n");
        res.end("data: [DONE]\n\n");
      } catch (error) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: String(error) }));
      }
    });
    await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const probe = createServer();
    await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    writeFileSync(
      path.join(root, "config.json"),
      JSON.stringify({
        agent: {
          userId: "workflow-owner",
          workspace,
          timeoutMs: 90000,
          maxConcurrent: 2,
        },
        gui: { host: "127.0.0.1", port, token: "workflow-synthetic-only" },
        pi: {
          command: process.execPath,
          args: [
            path.join(
              root,
              "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
            ),
            "--approve",
          ],
          thinking: "off",
          transport: "rpc",
          persistent: true,
          models: { fixture: "fixture/test" },
          defaultModel: "fixture",
          providers: [
            {
              id: "fixture",
              api: "openai-completions",
              baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`,
              allowLocal: true,
              models: [{ id: "test", contextWindow: 128000, maxTokens: 2048 }],
            },
          ],
        },
        sandbox: { backend: "docker", network: "none" },
        telegram: { enabled: false },
        delegations: {
          worker: "pi",
          pollIntervalMs: 100,
          timeoutMs: 90000,
          reviewTimeoutMs: 60000,
        },
      }),
    );
    const child = spawn(process.execPath, [path.join(root, "src/main.ts")], {
      cwd: root,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    child.stdout.on("data", (chunk) => (log += chunk));
    child.stderr.on("data", (chunk) => (log += chunk));
    const request = async (route, body) => {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "x-token": "workflow-synthetic-only",
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const value = await response.json();
      if (!response.ok) throw new Error(JSON.stringify(value));
      return value;
    };
    let db;
    try {
      let status;
      for (let i = 0; i < 200; i++) {
        if (child.exitCode !== null) throw new Error(log);
        try {
          status = await request("/api/status");
          break;
        } catch {}
        await delay(100);
      }
      assert(status, "temporary main did not start\n" + log);
      await assert.rejects(
        () =>
          request("/api/requests", {
            text: "synthetic retired channel",
            source: { channel: "telegram", chatId: "42" },
          }),
        /本地工作台/,
      );
      await assert.rejects(
        () =>
          request("/api/delegations", {
            task: "synthetic retired executor",
            cwd: workspace,
            worker: "kimi",
          }),
        /受管 pi 执行器/,
      );
      const retiredBackend = await fetch(
        `http://127.0.0.1:${port}/api/settings`,
        {
          method: "PATCH",
          headers: {
            "x-token": "workflow-synthetic-only",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            sandbox: { backend: "host", network: "none" },
          }),
        },
      );
      assert.equal(retiredBackend.status, 400);
      assert.match((await retiredBackend.json()).error, /执行环境/);
      const runtime = await request("/api/runtime");
      assert.deepEqual(
        runtime.executors.map((executor) => executor.id),
        ["pi"],
      );
      assert.equal(runtime.capabilities.id, "docker");
      assert.equal(runtime.capabilities.available, true);
      assert(!Object.hasOwn(runtime, "windowsSandbox"));
      const conversation = (
        await request("/api/conversations", {
          title: "workflow",
          mode: "coding",
          projectPath: workspace,
        })
      ).conversation;
      const accepted = await request("/api/requests", {
        text: "请通过后台任务创建 result.txt，并执行独立验收。",
        conversationId: conversation.id,
        idempotencyKey: "workflow-one",
      });
      let job;
      for (let i = 0; i < 1000; i++) {
        const jobs = (await request("/api/delegations")).jobs;
        job = jobs[0];
        if (job?.reviewStatus === "passed" && job.notifiedAt) break;
        if (job && ["failed", "timed_out"].includes(job.status))
          throw new Error(JSON.stringify(job) + "\n" + log);
        await delay(100);
      }
      assert.equal(job?.status, "completed", JSON.stringify(job) + "\n" + log);
      assert.equal(
        job?.reviewStatus,
        "passed",
        JSON.stringify(job) + "\n" + log,
      );
      assert.equal(
        readFileSync(path.join(workspace, "result.txt"), "utf8"),
        "isolated worker\n",
      );
      assert(
        observed.some((item) => item.kind === "reviewer" && item.tools > 0),
      );
      assert(observed.some((item) => item.kind === "worker" && item.tools > 0));
      assert(
        !observed.some((item) =>
          /SYNTHETIC_PRIVATE_CREDENTIAL|run_[A-Za-z0-9_-]{40}/.test(item.body),
        ),
      );
      db = new DatabaseSync(path.join(root, "data/personal-agent.sqlite"), {
        readOnly: true,
      });
      const worker = db
        .prepare("SELECT parent_run_id,payload FROM runs WHERE kind='worker'")
        .get();
      assert.equal(worker.parent_run_id, accepted.request.id);
      assert.equal(
        db
          .prepare("SELECT status FROM task_goals WHERE id=?")
          .get("task:" + accepted.request.id).status,
        "completed",
      );
      assert.equal(
        db
          .prepare("SELECT status FROM task_goals WHERE id=?")
          .get("goal:" + job.id).status,
        "completed",
      );
      assert.equal(
        db
          .prepare(
            "SELECT count(*) AS n FROM tool_operations WHERE name='agent_dispatch' AND status='completed'",
          )
          .get().n,
        1,
      );
      assert(
        db.prepare("SELECT count(*) AS n FROM notifications").get().n >= 2,
      );
      assert(
        db
          .prepare(
            "SELECT count(*) AS n FROM model_http_requests WHERE status='completed'",
          )
          .get().n >= 6,
      );
      const instances = db
        .prepare("SELECT backend,policy FROM runtime_instances")
        .all();
      assert(instances.length >= 3);
      assert(
        instances.every(
          (instance) =>
            instance.backend === "docker" &&
            JSON.parse(instance.policy).actual.rootReadOnly,
        ),
      );
    } finally {
      db?.close();
      await request("/api/shutdown", {}).catch(() => child.kill("SIGTERM"));
      await Promise.race([
        new Promise((resolve) => child.once("close", resolve)),
        delay(20000, undefined, { ref: false }),
      ]);
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await new Promise((resolve) => child.once("close", resolve));
      }
      upstream.closeAllConnections();
      await new Promise((resolve) => upstream.close(resolve));
      const state = path.join(root, "data/personal-agent.sqlite");
      if (existsSync(state)) {
        const check = new DatabaseSync(state, { readOnly: true });
        try {
          const resources = check
            .prepare("SELECT status,resources FROM runtime_instances")
            .all();
          assert(
            resources.every((row) => row.status === "cleaned"),
            JSON.stringify(resources),
          );
        } finally {
          check.close();
        }
      }
      assert(root.startsWith(path.resolve(tmpdir()) + path.sep));
      rmSync(root, { recursive: true, force: true });
    }
  },
);
