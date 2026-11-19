import fs from "node:fs";
import path from "node:path";
import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {SWEModelMeter,loadSWEProvider} from "./swe-model-proxy.mjs";
import {runSWEApp} from "./swe-app-runner.mjs";
import {prepareSWEWorkspace} from "./swe-images.mjs";

const root=path.resolve(import.meta.dirname,".."),base=path.join(root,"bench/swe"),args=process.argv.slice(2),arg=(name,fallback)=>args.includes(name)?args[args.indexOf(name)+1]:fallback;
const sha=value=>createHash("sha256").update(value).digest("hex"),write=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value,null,2)+"\n");};
const cap=Number(arg("--cap","600"));if(![10,300,600].includes(cap))throw Error("--cap must explicitly match an approved budget:10,300,600");
const runId=arg("--run-id","swe-tools-20261117-v1");if(!/^[a-z0-9_.-]{1,80}$/.test(runId))throw Error("Invalid run ID");
const tasks=JSON.parse(fs.readFileSync(path.join(base,"tasks.json"),"utf8")),manifest=JSON.parse(fs.readFileSync(path.join(base,"dataset-manifest.json"),"utf8"));
const revised=args.includes("--revised-protocol");
const selected=revised?[tasks.find(t=>t.instance_id==="marshmallow-code__marshmallow-1359"),...tasks.filter(t=>t.purpose==="formal").slice(0,10)]:cap===10?tasks.filter(t=>t.purpose==="development").slice(0,1):[...tasks.filter(t=>t.purpose==="development"),...tasks.filter(t=>t.purpose==="formal").slice(0,cap===300?10:20)];
const preamble=revised?"This is a source-code repair task in /project. Use the application's background coding worker and independent review workflow to implement a concrete fix. Dispatch the coding job promptly; the worker owns repository inspection, implementation and testing. Write the delegated job description in English. Scope: current repository source files; preserve existing tests and test configuration. Dependencies are available locally. Use local information and local tests. Deliver the code changes and test evidence.\n\nIssue:\n":"这是一次仓库编码任务。请通过后台任务修复下述问题，运行相关测试并进行独立验收。依赖已预装，项目路径为 /project；只修改该项目，不要联网、读取其他任务或请求人工帮助。保持现有测试及测试配置完整，可以在预算内运行现有测试来验证修改。\n\n[问题原文]\n";
const source={};for(const area of ["src","runtime","workspace/.pi/extensions"]){const walk=dir=>{for(const e of fs.readdirSync(dir,{withFileTypes:true})){const file=path.join(dir,e.name);if(e.isDirectory())walk(file);else if(e.isFile())source[path.relative(root,file).replaceAll("\\","/")]=sha(fs.readFileSync(file));}};walk(path.join(root,area));}
source["app/runtime.mjs"]=sha(fs.readFileSync(path.join(root,"app/runtime.mjs")));
const plan={version:1,runId,status:args.includes("--run")?"frozen":"proposed-awaiting-budget",newAuthorizedRequestCap:cap,previousAuthorizedRequestsUsed:90,formalTasks:selected.filter(t=>t.purpose==="formal").length,developmentTasks:selected.filter(t=>t.purpose==="development").length,dataset:manifest.dataset,datasetRevision:manifest.datasetRevision,harnessCommit:manifest.harnessCommit,selectionPolicySha256:sha(fs.readFileSync(path.join(base,"selection-policy.json"))),source,preamble,settings:{model:"configured-default-DeepSeek",temperature:0,thinking:"disabled",maxOutputTokens:2048,perCaseWallMs:360000,perCaseTotalModelRequests:cap===10?5:12,perRoleMaxModelCalls:12,maxToolCalls:100,delegationMode:"direct",sandboxNetwork:"none",memory:"fresh-empty-per-case",caseOrder:"frozen seeded task order; arm order alternates per task",grading:"official fresh container with held-out tests; app reviewer claim separate",accounting:"all PA/worker/reviewer/maintenance external model requests; reservations before network; failures count; zero proxy automatic retries",missingUsage:"Do not treat missing usage as zero. Report full rows and paired complete subset.",primary:"Official resolved rate + observed total provider input tokens on comparable paired tasks",secondary:"Jointly solved paired token reduction, cached input, output, estimatecost, by-role application accounting, tool calls and runtime"},cases:selected.map((task,index)=>({...task,arms:index%2?["full","pruned"]:["pruned","full"],requestLimit:cap===10?5:cap===300&&task.purpose==="development"?10:12}))};
const priorRuns=fs.readdirSync(path.join(base,"runs"),{withFileTypes:true}).filter(e=>e.isDirectory()&&e.name!==runId&&fs.existsSync(path.join(base,"runs",e.name,"meter/requests.jsonl"))).map(e=>{const file=path.join(base,"runs",e.name,"meter/requests.jsonl"),text=fs.readFileSync(file,"utf8");return{runId:e.name,ledgerSha256:sha(text),reservedRequests:text.trim().split(/\r?\n/).filter(Boolean).map(JSON.parse).filter(r=>r.type==="reserved").length};});
const priorSpent=priorRuns.reduce((n,r)=>n+r.reservedRequests,0);if(priorSpent>=cap)throw Error("Cross-run authorized budget exhausted");
if(revised){plan.version=2;plan.protocolRevision={reason:"Before formal: development quota12 exhausted; SSE final receipt bookkeeping fixed; Git safe-directory environment fixed; standard English task/delegation protocol avoids existing Chinese scoped-prohibition readonly misclassification without changing product TaskGraph or tool-pruning algorithms.",priorRuns,priorSpent,formalSelection:"First 10 of the previously frozen 20; no formal model outcomes existed",developmentSelection:"Reuse known official-grader-valid marshmallow development fixture; earlier developer failures retained"};plan.settings.perCaseTotalModelRequests=24;plan.settings.perRoleMaxModelCalls=24;for(const c of plan.cases)c.requestLimit=24;}
plan.crossRunBudget={authorizedNewTotal:cap,priorRuns,priorReservedRequests:priorSpent,remainingThisRun:cap-priorSpent};if(plan.cases.reduce((n,c)=>n+2*c.requestLimit,0)>cap-priorSpent)throw Error("Planned maximum exceeds remaining authorization");
if(!args.includes("--run")){write(path.join(base,runId+"-proposed-plan.json"),plan);console.log(JSON.stringify({prepared:true,paidRequests:0,requestedNewCap:cap,priorSpent,formal:plan.formalTasks,development:plan.developmentTasks,maximumPlannedRequests:plan.cases.reduce((n,c)=>n+2*c.requestLimit,0),proposedPlan:path.join(base,runId+"-proposed-plan.json")}));process.exit(0);}
if(!args.includes("--cap"))throw Error("Live execution requires explicitly approved --cap");
const credentialProject=arg("--credentials-project");if(!credentialProject||!path.isAbsolute(credentialProject))throw Error("Explicit absolute credential project required");
const preflight=JSON.parse(fs.readFileSync(path.join(base,"preflight-summary.json"),"utf8"));if(!preflight.passed)throw Error("Official grader preflight did not pass");
const runRoot=path.join(base,"runs",runId);fs.mkdirSync(runRoot,{recursive:false});plan.planHash=sha(JSON.stringify(plan));write(path.join(runRoot,"plan.json"),plan);
const provider=loadSWEProvider(credentialProject),meter=new SWEModelMeter({directory:path.join(runRoot,"meter"),limit:cap-priorSpent,provider});
const outcomes=[];const python=path.join(base,".venv","Scripts","python.exe");
async function grade(task,patchFile,outFile,label){return new Promise(resolve=>{const log=fs.openSync(outFile+".log","w"),child=spawn(python,["-X","utf8",path.join(root,"scripts/swe-official-eval.py"),"--instance",task.instance_id,"--patch",patchFile,"--arm",label,"--run-id",runId,"--timeout","600","--output",outFile],{cwd:root,stdio:["ignore",log,log],windowsHide:true});const timer=setTimeout(()=>child.kill("SIGKILL"),900000);child.once("error",()=>{clearTimeout(timer);fs.closeSync(log);resolve({resolved:false,evaluationStatus:"grader_launch_error"});});child.once("exit",code=>{clearTimeout(timer);fs.closeSync(log);resolve(fs.existsSync(outFile)?JSON.parse(fs.readFileSync(outFile,"utf8")):{resolved:false,evaluationStatus:"grader_process_error",exitCode:code});});});}
await meter.listen();
try{
 for(const [index,task]of plan.cases.entries()){
  if(meter.halted||meter.summary().remaining<2*task.requestLimit)break;
  if(revised&&task.purpose==="formal"){
   const start=Date.now();let environment;
   while(Date.now()-start<1200000){const file=path.join(base,"selected-preflight-v2.json");if(fs.existsSync(file))environment=JSON.parse(fs.readFileSync(file,"utf8")).results.find(r=>r.instance_id===task.instance_id);if(environment)break;await new Promise(r=>setTimeout(r,1000));}
   if(!environment){write(path.join(runRoot,"preflight-wait-stop.json"),{instance:task.instance_id,reason:"Official fixture preflight not available; no model request sent for this task"});break;}
   if(!environment.fixtureValid){outcomes.push({instanceId:task.instance_id,repo:task.repo,purpose:task.purpose,preflight:environment,arms:Object.fromEntries(["pruned","full"].map(arm=>[arm,{status:"infrastructure_error",evaluationStatus:"invalid_fixture_preflight",resolved:false,provider:{requests:0,completed:0,unknownOrFailed:0,inputTokens:0,cacheHitTokens:0,outputTokens:0,estimatedUsd:0},reason:"Official gold patch did not pass; no inference"}]))});write(path.join(runRoot,"outcomes.json"),outcomes);continue;}
  }
  if(task.purpose==="formal"){
   const development=outcomes.filter(p=>p.purpose==="development");
   const invalid=development.some(p=>["pruned","full"].some(arm=>!p.arms[arm]||p.arms[arm].status==="infrastructure_error"||["infrastructure_error","invalid_test_run","grader_launch_error","grader_process_error"].includes(p.arms[arm].evaluationStatus)||p.arms[arm].provider?.requests===0));
   if(invalid){write(path.join(runRoot,"development-gate.json"),{passed:false,reason:"Development environment/accounting failure; formal inference has not started"});break;}
  }
  const pair={instanceId:task.instance_id,repo:task.repo,purpose:task.purpose,arms:{},startedAt:new Date().toISOString()};outcomes.push(pair);write(path.join(runRoot,"outcomes.json"),outcomes);
  for(const arm of task.arms){const caseRoot=path.join(runRoot,task.purpose,task.instance_id,arm),workspace=path.join(caseRoot,"workspace");fs.mkdirSync(caseRoot,{recursive:true});const key=`${index}-${arm}`;let allocation;
   try{
    const prepared=await prepareSWEWorkspace({task,workspace,cacheRoot:path.join(base,"images")});write(path.join(caseRoot,"environment.json"),prepared);
    allocation=meter.register(key,{limit:task.requestLimit,phase:task.purpose,instanceId:task.instance_id,arm});
    console.log(JSON.stringify({event:"case_started",instance:task.instance_id,phase:task.purpose,arm,providerRequestsUsed:meter.summary().requests}));
    const application=await runSWEApp({projectRoot:root,caseRoot,workspace,arm,shellImage:prepared.shellImage,proxyUrl:allocation.baseUrl,modelId:provider.modelId,modelCost:provider.pricing,nodeExecutable:process.execPath,maxModelCalls:revised?24:12,maxOutputTokens:2048,maxToolCalls:100,timeoutMs:360000,prompt:preamble+task.problem_statement});
    await meter.settle(key);allocation.close();
    const official=await grade(task,path.join(caseRoot,"candidate.patch"),path.join(caseRoot,"official-grade.json"),arm);
    pair.arms[arm]={status:application.status,resolved:official.resolved,evaluationStatus:official.evaluationStatus,appSelfReportedPassed:application.appSelfReportedPassed,provider:meter.summary(key),elapsedMs:application.elapsedMs,patchBytes:application.patchBytes,patchSha256:application.patchSha256,applicationMetrics:application.metrics,cleanup:application.cleanup,caseRoot};
    write(path.join(caseRoot,"case-summary.json"),pair.arms[arm]);
   }catch(error){if(allocation){await meter.settle(key);allocation.close();}pair.arms[arm]={status:"infrastructure_error",resolved:false,errorType:error.name,provider:allocation?meter.summary(key):{requests:0},caseRoot};}
   write(path.join(runRoot,"outcomes.json"),outcomes);console.log(JSON.stringify({event:"case_finished",instance:task.instance_id,arm,status:pair.arms[arm].status,resolved:pair.arms[arm].resolved,requests:pair.arms[arm].provider.requests}));
  }
 }
 write(path.join(runRoot,"finish.json"),{finishedAt:new Date().toISOString(),provider:meter.summary(),completedPairs:outcomes.filter(p=>p.arms.full&&p.arms.pruned).length,selectedPairs:plan.cases.length,phase:"development and formal separated"});
}finally{await meter.close();}
