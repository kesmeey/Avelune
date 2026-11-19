import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {SWEModelMeter} from "./swe-model-proxy.mjs";

test("concurrent model requests share a durable global cap, failed attempts consume budget, and credentials never enter ledger",async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"swe-meter-test-")),key="SYNTHETIC_MODEL_SECRET_DO_NOT_LOG";let externalCalls=0;
 const meter=new SWEModelMeter({directory:root,limit:2,provider:{modelId:"fixture",endpoint:"https://api.deepseek.com/chat/completions",key,pricing:{input:.3,output:1.2,cacheRead:.006}},fetchImpl:async()=>{const call=++externalCalls;await new Promise(r=>setTimeout(r,5));if(call===1)return new Response('{}',{status:503});return new Response(JSON.stringify({choices:[{message:{role:"assistant",content:"synthetic"}}],usage:{prompt_tokens:100,prompt_cache_hit_tokens:50,completion_tokens:10}}),{status:200,headers:{"content-type":"application/json"}});}});
 try{await meter.listen();const allocation=meter.register("case-a",{limit:5,phase:"test",instanceId:"fixture",arm:"full"});const results=await Promise.all(Array.from({length:5},()=>fetch(allocation.baseUrl+"/chat/completions",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({model:"fixture",messages:[],tools:[],stream:false})})));
  await meter.settle("case-a");assert.equal(externalCalls,2);assert.equal(meter.summary().requests,2);assert.equal(meter.summary().unknownOrFailed,1);assert.equal(results.filter(r=>r.status===429).length,3);const text=fs.readFileSync(meter.ledger,"utf8");assert(!text.includes(key));const events=text.trim().split(/\r?\n/).map(JSON.parse);assert.equal(events.filter(r=>r.type==="reserved").length,2);assert.equal(events.filter(r=>r.type==="settled").length,2);
 }finally{await meter.close();assert(path.basename(root).startsWith("swe-meter-test-")&&path.dirname(root)===path.resolve(os.tmpdir()));fs.rmSync(root,{recursive:true,force:true});}
});

test("normal SSE client close after final usage is a known complete receipt",async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"swe-meter-test-"));
 const meter=new SWEModelMeter({directory:root,limit:1,provider:{modelId:"fixture",endpoint:"https://synthetic.invalid",key:"synthetic",pricing:{input:.3,output:1.2,cacheRead:.006}},fetchImpl:async(_url,options)=>new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('data: {"choices":[{"finish_reason":"stop","delta":{}}],"usage":{"prompt_tokens":100,"completion_tokens":10,"prompt_cache_hit_tokens":50}}\n\ndata: [DONE]\n\n'));options.signal.addEventListener("abort",()=>controller.error(new DOMException("Aborted","AbortError")),{once:true});}}),{status:200,headers:{"content-type":"text/event-stream"}})});
 try{await meter.listen();const c=meter.register("done",{limit:1,phase:"test",instanceId:"fixture",arm:"pruned"});const response=await fetch(c.baseUrl+"/chat/completions",{method:"POST",headers:{"content-type":"application/json","x-swe-model-request-id":"fixture-id","x-swe-role":"worker"},body:JSON.stringify({messages:[],tools:[],stream:true})});const reader=response.body.getReader();await reader.read();await reader.cancel();await meter.settle(c.key);assert.equal(meter.summary().completed,1);assert.equal(meter.summary().inputTokens,100);assert.equal(meter.requests[0].clientClosedAfterFinalReceipt,true);assert.equal(meter.requests[0].appModelRequestId,"fixture-id");assert.equal(meter.requests[0].role,"worker");}
 finally{await meter.close();assert(path.basename(root).startsWith("swe-meter-test-")&&path.dirname(root)===path.resolve(os.tmpdir()));fs.rmSync(root,{recursive:true,force:true});}
});
