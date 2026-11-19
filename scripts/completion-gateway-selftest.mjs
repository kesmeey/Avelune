import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { CredentialStore } from "../src/credential-store.ts";
import { AppDatabase } from "../src/database.ts";
import { PolicyService } from "../src/policy.ts";
import { RunService } from "../src/run-service.ts";
import { ModelGateway } from "../src/model-gateway.ts";
function directory(t) {
  const root = mkdtempSync(path.join(tmpdir(), "selftest-model-gateway-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
test("credentials persist encrypted, survive reload, and never appear in storage metadata", (t) => {
  const root = directory(t),
    store = new CredentialStore(root, { portable: true }),
    secret = "synthetic-provider-key-123",
    reference = store.put("provider/example", secret);
  assert.equal(
    new CredentialStore(root, { portable: true }).get(reference),
    secret,
  );
  assert(
    !readFileSync(path.join(root, "credentials.json"), "utf8").includes(secret),
  );
  assert(!JSON.stringify(store.list()).includes(secret));
  assert.throws(() => store.get("credential:missing"), /配置/);
});
test(
  "Windows DPAPI binds project credentials to the current user",
  { skip: process.platform !== "win32", timeout: 30000 },
  (t) => {
    const root = directory(t),
      store = new CredentialStore(root),
      reference = store.put("synthetic", "dpapi-synthetic-secret");
    assert.equal(
      new CredentialStore(root).get(reference),
      "dpapi-synthetic-secret",
    );
    assert(
      !readFileSync(path.join(root, "credentials.json"), "utf8").includes(
        "dpapi-synthetic-secret",
      ),
    );
    assert.equal(store.list()[0].scheme, "dpapi-current-user");
  },
);
test(
  "model gateway keeps upstream keys out of agent requests, accounts usage and enforces run budgets",
  { timeout: 30000 },
  async (t) => {
    const root = directory(t),
      workspace = path.join(root, "project");
    mkdirSync(workspace);
    const db = new AppDatabase(path.join(root, "state.sqlite")),
      policy = new PolicyService(db),
      runs = new RunService(db, policy, "owner", workspace),
      store = new CredentialStore(path.join(root, "secrets"), {
        portable: true,
      });
    const secret = "synthetic-upstream-model-key",
      reference = store.put("provider/test", secret);
    let calls = 0,
      authorization = "";
    const upstream = createServer(async (req, res) => {
      calls++;
      authorization = req.headers.authorization;
      for await (const _ of req) {
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          {
            choices: [
              { message: { role: "assistant", content: "synthetic response" } },
            ],
            usage: {
              prompt_tokens: 12,
              completion_tokens: 8,
              total_tokens: 20,
            },
          },
          null,
          2,
        ),
      );
    });
    await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const gateway = new ModelGateway(db, policy, store, (id) =>
      runs.signal(id),
    );
    gateway.configure([
      {
        id: "fixture",
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`,
        allowLocal: true,
        credentialRef: reference,
        models: [
          { id: "test", maxTokens: 1000, cost: { input: 1, output: 2 } },
        ],
      },
    ]);
    const port = await gateway.listen();
    try {
      const context = runs.begin({
        mode: "research",
        budget: { maxModelCalls: 1, maxTokens: 10000, maxCost: 1 },
      });
      const request = (token) =>
        fetch(`http://127.0.0.1:${port}/model/fixture/chat/completions`, {
          method: "POST",
          headers: {
            authorization: "Bearer " + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: "test",
            messages: [{ role: "user", content: "synthetic only" }],
            stream: false,
          }),
        });
      const first = await request(context.token);
      assert.equal(first.status, 200);
      assert(!JSON.stringify(await first.json()).includes(secret));
      assert.equal(authorization, "Bearer " + secret);
      const second = await request(context.token);
      assert.notEqual(second.status, 200);
      await second.text();
      assert.equal(calls, 1);
      const record = db.sql
        .prepare("SELECT * FROM model_http_requests WHERE run_id=?")
        .get(context.id);
      assert.equal(JSON.parse(record.usage).totalTokens, 20);
      assert.equal(Number(record.cost), 0.000028);
      assert(
        !JSON.stringify(gateway.registry("http://agent-only")).includes(secret),
      );
      assert.equal((await request("invalid-run-token")).status, 401);
      runs.finish(context, { ok: true });
      assert.equal((await request(context.token)).status, 401);
    } finally {
      await gateway.close();
      await new Promise((resolve) => upstream.close(resolve));
      await runs.shutdown();
      db.close();
    }
  },
);
