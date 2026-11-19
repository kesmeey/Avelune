import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AppDatabase } from "../src/database.ts";
import { SandboxService } from "../src/sandbox.ts";

function setup(t) {
  const root = mkdtempSync(path.join(tmpdir(), "pa-sandbox-test-"));
  const project = path.join(root, "project");
  mkdirSync(project);
  const database = new AppDatabase(path.join(root, "state.sqlite"));
  const sandbox = new SandboxService(
    database,
    { backend: "docker", image: "node:24-bookworm-slim", network: "none" },
    path.join(root, "artifacts"),
    undefined,
    (text) => text.replaceAll("SYNTHETIC_LOG_KEY", "[REDACTED]"),
  );
  const identity = {
    runId: "synthetic-run",
    projectPath: project,
    mode: "research",
    role: "assistant",
  };
  t.after(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, project, database, sandbox, identity };
}

test(
  "Docker enforces a read-only project, an immutable root and a separate environment",
  { timeout: 30000 },
  async (t) => {
    const f = setup(t);
    writeFileSync(path.join(f.project, "sentinel.txt"), "unchanged");
    writeFileSync(path.join(f.project, ".env"), "SYNTHETIC_FILE_SECRET=hidden");
    process.env.PA_SYNTHETIC_SECRET = "host-only-synthetic-secret";
    t.after(() => {
      delete process.env.PA_SYNTHETIC_SECRET;
    });
    const script = `const fs=require('fs');console.log(fs.readFileSync('/project/sentinel.txt','utf8'));console.log(fs.readFileSync('/project/.env','utf8'));for(const file of ['/project/sentinel.txt','/etc/pa-write-test']){try{fs.writeFileSync(file,'changed');console.log('UNEXPECTED_WRITE')}catch(e){console.log('blocked:'+e.code)}}console.log('secret:'+String(process.env.PA_SYNTHETIC_SECRET));console.log(fs.readFileSync('/proc/net/route','utf8'));`;
    const result = await f.sandbox.execute(f.identity, {
      command: "node -e " + JSON.stringify(script),
    });
    assert.equal(result.ok, true, result.output);
    assert.match(result.output, /unchanged/);
    assert.doesNotMatch(
      result.output,
      /UNEXPECTED_WRITE|host-only-synthetic-secret|SYNTHETIC_FILE_SECRET/,
    );
    assert.match(result.output, /blocked:/);
    assert.equal(
      readFileSync(path.join(f.project, "sentinel.txt"), "utf8"),
      "unchanged",
    );
    assert(
      !result.output.split("\n").some((line) => /^\S+\s+00000000\s/.test(line)),
      "network=none must not expose a default route",
    );
    assert(
      f.database.sql
        .prepare("SELECT id FROM artifacts WHERE id=?")
        .get(result.artifactId),
    );
  },
);

test(
  "Docker coding commands write to the selected project and retain full output artifacts",
  { timeout: 30000 },
  async (t) => {
    const f = setup(t);
    const result = await f.sandbox.execute(
      { ...f.identity, mode: "coding" },
      {
        command:
          "node -e \"require('fs').writeFileSync('/project/result.txt','complete');console.log('output '.repeat(6000));console.log('SYNTHETIC_LOG_KEY')\"",
      },
    );
    assert.equal(result.ok, true, result.output);
    assert.equal(
      readFileSync(path.join(f.project, "result.txt"), "utf8"),
      "complete",
    );
    assert.equal(result.truncated, true);
    const artifact = f.database.sql
      .prepare("SELECT * FROM artifacts WHERE id=?")
      .get(result.artifactId);
    assert(readFileSync(artifact.path, "utf8").length > result.output.length);
    assert.doesNotMatch(
      readFileSync(artifact.path, "utf8"),
      /SYNTHETIC_LOG_KEY/,
    );
    assert.match(result.output, /\[REDACTED\]/);
  },
);

test(
  "Docker cancellation confirms cleanup of the owned container",
  { timeout: 30000 },
  async (t) => {
    const f = setup(t);
    const abort = new AbortController();
    const work = f.sandbox.execute(
      f.identity,
      { command: 'node -e "setInterval(()=>{},1000)"', timeoutMs: 20000 },
      abort.signal,
    );
    const timer = setTimeout(
      () => abort.abort(new Error("synthetic cancellation")),
      1500,
    );
    try {
      await assert.rejects(work, /synthetic cancellation/);
    } finally {
      clearTimeout(timer);
    }
    assert.equal(
      f.database.sql.prepare("SELECT status FROM sandbox_instances").get()
        .status,
      "cancelled",
    );
  },
);
