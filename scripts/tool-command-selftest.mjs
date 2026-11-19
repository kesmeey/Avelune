import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runJsonCommand } from "../src/tool-command.ts";
const strictTree = process.env.PA_SELFTEST_REQUIRE_TREE_CLEANUP === "1";

function fixture(t) {
  const parent = path.resolve(tmpdir());
  const root = mkdtempSync(path.join(parent, "pa-tool-command-selftest-"));
  const file = path.join(root, "fake-cli.mjs");
  writeFileSync(file, `
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const mode = process.argv[2];
if (mode === 'unicode') {
  const bytes = Buffer.from(JSON.stringify({ok:true,text:'你好🔑'}));
  const cut = bytes.indexOf(Buffer.from('你')) + 1;
  process.stdout.write(bytes.subarray(0,cut)); setTimeout(() => process.stdout.write(bytes.subarray(cut)),20);
} else if (mode === 'large') process.stdout.write(JSON.stringify({ok:true,text:'中'.repeat(100000)}));
else if (mode === 'timeout' || mode === 'cancel') { writeFileSync(process.argv[3], String(process.pid)); setInterval(() => {},1000); }
else if (mode === 'stdout') { process.stdout.write('x'.repeat(50000)); setInterval(() => {},1000); }
else if (mode === 'stderr') { process.stderr.write('PRIVATE_CREDENTIAL'.repeat(5000)); setInterval(() => {},1000); }
else if (mode === 'mixed') process.stdout.write('diagnostic\\n'+JSON.stringify({ok:true}));
else if (mode === 'failure') { process.stdout.write(JSON.stringify({ok:true})); process.exitCode=2; }
else if (mode === 'business') { process.stdout.write(JSON.stringify({ok:false,error:'no subtitles'})); process.exitCode=1; }
else if (mode === 'tree') { writeFileSync(process.argv[3], String(process.pid)); spawn(process.execPath,[process.argv[1],'cancel',process.argv[3]+'.child'],{stdio:'inherit'}); setInterval(() => {},1000); }
else if (mode === 'schema') process.stdout.write('{}');
else process.stdout.write(JSON.stringify({ok:true,arg:process.argv[3]}));
`);
  t.after(() => { assert.equal(path.dirname(root), parent); assert(path.basename(root).startsWith("pa-tool-command-selftest-")); rmSync(root, { recursive: true, force: true }); });
  return { root, run: (mode, options = {}, arg = "") => runJsonCommand({ command: process.execPath, args: [file, mode, arg], cwd: root, timeoutMs: 4000, ...options }) };
}

test("command waits for drained close and handles split UTF-8, final JSON without newline and large output", async (t) => {
  const { run } = fixture(t);
  assert.equal((await run("unicode")).text, "你好🔑");
  assert.equal((await run("large")).text.length, 100000);
  assert.equal((await run("normal", {}, "literal;$(must-not-execute)")).arg, "literal;$(must-not-execute)");
});

test("command stdout must be one JSON document, and a nonzero exit cannot claim success", async (t) => {
  const { run } = fixture(t);
  await assert.rejects(run("mixed"), (error) => error.details.code === "CLI_JSON");
  await assert.rejects(run("failure"), (error) => error.details.code === "CLI_EXIT");
  await assert.rejects(run("schema"), (error) => error.details.code === "CLI_RESULT");
  assert.deepEqual(await run("business"), { ok: false, error: "no subtitles" });
});

test("stdout and stderr floods stop their own command without exposing diagnostics", async (t) => {
  const { run } = fixture(t);
  for (const mode of ["stdout", "stderr"]) await assert.rejects(run(mode, { maxStdoutBytes: 1000, maxStderrBytes: 1000 }), (error) => {
    const expected = mode === "stdout" ? "STDOUT_LIMIT" : "STDERR_LIMIT";
    assert((strictTree ? [expected] : [expected, "CLI_CLEANUP_UNCONFIRMED"]).includes(error.details.code)); assert(!error.message.includes("PRIVATE_CREDENTIAL")); return true;
  });
});

test("timeout and cancellation stop the owned child before settling; pre-cancelled calls never start", async (t) => {
  const { root, run } = fixture(t);
  for (const mode of ["timeout", "cancel"]) {
    const pidFile = path.join(root, mode + ".pid");
    const controller = new AbortController();
    const timer = mode === "cancel" ? setTimeout(() => controller.abort(), 300) : undefined;
    try {
      await assert.rejects(run(mode, { timeoutMs: mode === "timeout" ? 300 : 4000, signal: controller.signal }, pidFile), (error) => (strictTree ? ["CLI_TIMEOUT", "CANCELLED"] : ["CLI_TIMEOUT", "CANCELLED", "CLI_CLEANUP_UNCONFIRMED"]).includes(error.details.code));
      const pid = Number(readFileSync(pidFile, "utf8"));
      assert.throws(() => process.kill(pid, 0), "owned fixture must have exited before return");
    } finally { clearTimeout(timer); }
  }
  const stopped = new AbortController(); stopped.abort();
  await assert.rejects(run("cancel", { signal: stopped.signal }), (error) => error.details.category === "cancelled");
});

test("process-tree stop also terminates a descendant before returning", { skip: process.platform === "win32" && !strictTree }, async (t) => {
  const { root, run } = fixture(t);
  const pidFile = path.join(root, "tree.pid");
  await assert.rejects(run("tree", { timeoutMs: 1000 }, pidFile), (error) => error.details.code === "CLI_TIMEOUT");
  for (const file of [pidFile, pidFile + ".child"]) {
    const pid = Number(readFileSync(file, "utf8"));
    assert.throws(() => process.kill(pid, 0), "the owned fixture process must have exited: " + pid);
  }
});
