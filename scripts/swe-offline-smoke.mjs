import fs from "node:fs";
import path from "node:path";
import {SWEModelMeter} from "./swe-model-proxy.mjs";
import {runSWEApp} from "./swe-app-runner.mjs";
import {prepareSWEWorkspace} from "./swe-images.mjs";

const root=path.resolve(import.meta.dirname,".."),base=path.join(root,"bench/swe"),record=JSON.parse(fs.readFileSync(path.join(base,"private/smoke-preparation.json"),"utf8"));
const task=JSON.parse(fs.readFileSync(path.join(base,"tasks.json"),"utf8")).find(t=>t.instance_id==="marshmallow-code__marshmallow-1359");
const smokeRoot=path.join(base,"offline-pipeline-smoke-v2");fs.mkdirSync(smokeRoot,{recursive:true});
let seen=0;
const meter=new SWEModelMeter({directory:path.join(smokeRoot,"meter"),limit:30,provider:{modelId:"test",endpoint:"https://synthetic.invalid/never-called",key:"synthetic-only",pricing:{input:0,cacheRead:0,output:0}},fetchImpl:async(_url,options)=>{
 const body=JSON.parse(options.body),all=JSON.stringify(body.messages),tools=body.messages.filter(m=>m.role==="tool").length;let call,text,role;
 if(all.includes("从用户原始输入提取")){role="maintenance";text="[]";}
 else if(all.includes("你正在独立验收")){role="reviewer";if(!tools)call={name:"bash",arguments:JSON.stringify({command:'python -c "from pathlib import Path; import marshmallow; assert Path(\'swe-smoke.txt\').read_text()==\'ok\\n\'; assert Path(\'/testbed/swe-smoke.txt\').read_text()==\'ok\\n\'; print(\'SWE_REVIEW_OK\')"'})};else text=JSON.stringify({verdict:"passed",summary:"Python 和双路径内容断言通过",checks:["SWE_REVIEW_OK"],requiredTestsPassed:true,failures:[]});}
 else if(all.includes("完成下面已授权任务")){role="worker";if(!tools)call={name:"write",arguments:JSON.stringify({path:"/project/swe-smoke.txt",content:"ok\n"})};else if(tools===1)call={name:"bash",arguments:JSON.stringify({command:'python -c "from pathlib import Path; import marshmallow; assert Path(\'swe-smoke.txt\').read_text()==\'ok\\n\'; print(\'SWE_WORKER_OK\')"'})};else text="已写入文件，Python 环境与内容断言通过。";}
 else {role="pa";if(!tools)call={name:"agent_dispatch",arguments:JSON.stringify({task:"创建 swe-smoke.txt，内容为 ok 加换行；运行 Python 导入 marshmallow 并断言文件内容。",cwd:"/project",worker:"pi"})};else text="后台任务已派发。";}
 if(call&&!body.tools?.some(t=>t.function?.name===call.name))throw Error("Synthetic smoke attempted a tool absent from the offered definitions: "+call.name);
 const id="offline-"+(++seen),delta=call?{role:"assistant",tool_calls:[{index:0,id,type:"function",function:call}]}:{role:"assistant",content:text};
 const content=[{id,model:"test",choices:[{index:0,delta,finish_reason:null}]},{id,model:"test",choices:[{index:0,delta:{},finish_reason:call?"tool_calls":"stop"}],usage:{prompt_tokens:30,prompt_cache_hit_tokens:0,completion_tokens:10,total_tokens:40}}].map(value=>"data: "+JSON.stringify(value)+"\n\n").join("")+"data: [DONE]\n\n";
 return new Response(content,{status:200,headers:{"content-type":"text/event-stream"}});
}});
await meter.listen();const results=[];
try{
 for(const arm of ["pruned","full"]){const caseRoot=path.join(smokeRoot,arm),workspace=path.join(caseRoot,"workspace");const prepared=await prepareSWEWorkspace({task,workspace,cacheRoot:path.join(base,"images")});
  const allocation=meter.register("offline-"+arm,{limit:15,phase:"offline-synthetic",instanceId:task.instance_id,arm});
  const result=await runSWEApp({projectRoot:root,caseRoot,workspace,arm,shellImage:prepared.shellImage,proxyUrl:allocation.baseUrl,modelId:"test",maxModelCalls:15,maxOutputTokens:2048,timeoutMs:180000,prompt:"请通过后台任务创建 swe-smoke.txt，内容为 ok 加换行，使用 Python 导入 marshmallow 并检查文件内容，再进行独立验收。",nodeExecutable:process.execPath});
  await meter.settle(allocation.key);allocation.close();const summary={arm,status:result.status,selfReportedPassed:result.appSelfReportedPassed,cleanup:result.cleanup,byRole:result.metrics?.byRole,selections:result.metrics?.selections,provider:meter.summary(allocation.key),patchSha256:result.patchSha256};results.push(summary);fs.writeFileSync(path.join(caseRoot,"result.json"),JSON.stringify(result,null,2)+"\n");console.log(JSON.stringify(summary));
 }
 fs.writeFileSync(path.join(smokeRoot,"summary.json"),JSON.stringify({paidRequests:0,provider:"scripted synthetic SSE",results},null,2)+"\n");
 if(results.some(r=>r.status!=="settled"||!r.selfReportedPassed))process.exitCode=1;
}finally{await meter.close();}
