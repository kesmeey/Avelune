import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { prepareSWEAppFixture, collectSWEAppMetrics, collectSWEPatch, settledSWEApplication } from "./swe-app-runner.mjs";

const project = path.resolve(import.meta.dirname, "..");
function temp(t) {
  const root=fs.mkdtempSync(path.join(tmpdir(),"swe-app-runner-test-"));
  t.after(()=>{assert(path.basename(root).startsWith("swe-app-runner-test-"));assert.equal(path.dirname(root),path.resolve(tmpdir()));fs.rmSync(root,{recursive:true,force:true});});
  return root;
}
const options=(root,workspace,arm)=>({projectRoot:project,caseRoot:path.join(root,arm),workspace,arm,shellImage:"swe-fixture:local",proxyUrl:"http://127.0.0.1:9999/case-one/v1",modelId:"fixture",prompt:"Repair the synthetic issue.",maxModelCalls:8,maxOutputTokens:2048,timeoutMs:90000});

test("isolated app fixture contains only public source and namespaced proxy configuration",async t=>{
  const root=temp(t),workspace=path.join(root,"project");fs.mkdirSync(workspace);
  const f=await prepareSWEAppFixture(options(root,workspace,"full"));
  const config=JSON.parse(fs.readFileSync(path.join(f.appRoot,"config.json"),"utf8"));
  assert.equal(config.agent.workspace,workspace);assert.equal(config.agent.maxModelCalls,8);assert.equal(config.pi.providers[0].authentication,"none");assert.equal(config.pi.providers[0].baseUrl,"http://127.0.0.1:9999/case-one/v1");assert.equal(config.sandbox.image,"swe-fixture:local");
  assert.equal(config.pi.providers[0].credentialRef,undefined);assert.equal(fs.existsSync(f.databasePath),false);assert.equal(fs.existsSync(path.join(f.appRoot,"memory")),false);assert(Object.keys(f.sourceHashes).length>40);
  await assert.rejects(prepareSWEAppFixture(options(root,workspace,"full")),/Refusing to reuse/);
});

test("accounting includes assistant, worker, reviewer and maintenance without duplicating run events",t=>{
  const root=temp(t),file=path.join(root,"state.sqlite"),db=new DatabaseSync(file);
  db.exec("CREATE TABLE runs(id TEXT,kind TEXT,status TEXT,parent_run_id TEXT,request_id TEXT,payload TEXT,created_at TEXT,updated_at TEXT); CREATE TABLE model_http_requests(id TEXT,run_id TEXT,provider TEXT,model TEXT,status TEXT,usage TEXT,cost REAL,started_at TEXT,finished_at TEXT,error TEXT); CREATE TABLE run_events(sequence INTEGER,run_id TEXT,type TEXT,payload TEXT,created_at TEXT);");
  const roles=[['pa','conversation','assistant'],['worker','worker','worker'],['review','review','reviewer'],['memory','memory_extract','maintenance']];
  for(const [id,kind,role]of roles){db.prepare("INSERT INTO runs VALUES(?,?,'completed',NULL,NULL,?,'2026-01-01T00:00:00Z','2026-01-01T00:00:01Z')").run(id,kind,JSON.stringify({identity:{role}}));db.prepare("INSERT INTO model_http_requests VALUES(?,?,'fixture','test','completed',?,.01,'2026-01-01T00:00:00Z','2026-01-01T00:00:01Z',NULL)").run(id,id,JSON.stringify({input:10,output:3,cacheRead:4,totalTokens:13}));}
  db.prepare("INSERT INTO run_events VALUES(1,'pa','model_tools_selected',?,'2026-01-01T00:00:00Z')").run(JSON.stringify({beforeCount:26,afterCount:6,mode:"task",tools:["read"]}));db.close();
  const metrics=collectSWEAppMetrics(file);assert.equal(metrics.modelRequests.length,4);assert.equal(metrics.totals.inputTokens,40);assert.equal(metrics.totals.outputTokens,12);assert.equal(metrics.totals.cacheReadTokens,16);assert.equal(metrics.byRole.maintenance.requests,1);assert.equal(metrics.byRole.reviewer.requests,1);assert.equal(metrics.selections.length,1);assert.equal(metrics.selections[0].role,"assistant");
  assert.equal(metrics.totals.tokenAccountingComplete,true);assert.equal(metrics.totals.missingUsageRequests,0);
  const interrupted=new DatabaseSync(file);interrupted.prepare("UPDATE model_http_requests SET usage=NULL,status='unknown' WHERE run_id='worker'").run();interrupted.close();
  const partial=collectSWEAppMetrics(file);assert.equal(partial.totals.tokenAccountingComplete,false);assert.equal(partial.totals.missingUsageRequests,1);
});

test("settlement waits for pending review, live model calls and auxiliary extraction",()=>{
  const base={runs:[],modelRequests:[],backgroundJobs:[]},request={status:"completed"},job={status:"completed",reviewStatus:"passed",notifiedAt:"now"};
  assert(settledSWEApplication(request,[job],base));
  assert(!settledSWEApplication(request,[{...job,reviewStatus:"pending"}],base));
  assert(!settledSWEApplication(request,[job],{...base,modelRequests:[{status:"running"}]}));
  assert(!settledSWEApplication(request,[job],{...base,backgroundJobs:[{status:"queued"}]}));
  assert(!settledSWEApplication(request,[job],{...base,runs:[{status:"waiting_input"}]}));
});

test("patch capture includes untracked implementation files and leaves git index unchanged",async t=>{
  const root=temp(t),workspace=path.join(root,"repo");fs.mkdirSync(workspace);
  const git=args=>{const result=spawnSync("git",args,{cwd:workspace,encoding:"utf8",windowsHide:true});assert.equal(result.status,0,result.stderr);return result.stdout;};
  git(["init","-q"]);git(["config","user.email","synthetic@example.invalid"]);git(["config","user.name","Synthetic Test"]);fs.writeFileSync(path.join(workspace,"code.py"),"value = 1\n");git(["add","code.py"]);git(["commit","-qm","synthetic baseline"]);
  fs.writeFileSync(path.join(workspace,"code.py"),"value = 2\n");fs.writeFileSync(path.join(workspace,"helper.py"),"answer = 42\n");
  const before=git(["ls-files","--stage"]),captured=await collectSWEPatch(workspace),after=git(["ls-files","--stage"]);
  assert(captured.patch.includes("+value = 2"));assert(captured.patch.includes("+answer = 42"));assert(captured.patch.includes("--- /dev/null"));assert.deepEqual(captured.untrackedFiles,["helper.py"]);assert.equal(before,after);
});
