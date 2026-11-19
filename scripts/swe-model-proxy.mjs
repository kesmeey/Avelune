import fs from "node:fs";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {createServer} from "node:http";
import {CredentialStore} from "../src/credential-store.ts";

export function loadSWEProvider(root){
 const config=JSON.parse(fs.readFileSync(path.join(root,"config.json"),"utf8"));
 const qualified=config.pi.models[config.pi.defaultModel],slash=qualified.indexOf("/"),provider=config.pi.providers.find(p=>p.id===qualified.slice(0,slash)),modelId=qualified.slice(slash+1),endpoint=new URL(provider.baseUrl);
 if(endpoint.protocol!=="https:"||endpoint.hostname!=="api.deepseek.com"||endpoint.username||endpoint.password||endpoint.search||endpoint.hash||!/^\/(v1\/?)?$/.test(endpoint.pathname))throw Error("Official configured DeepSeek endpoint required");
 endpoint.pathname=endpoint.pathname.replace(/\/$/,"")+"/chat/completions";
 return{modelId,endpoint:endpoint.href,key:new CredentialStore(path.join(root,"data/secrets")).get(provider.credentialRef),pricing:provider.models.find(m=>m.id===modelId)?.cost};
}

/** Actual forwarding boundary: every attempted provider request consumes one durable reservation. */
export class SWEModelMeter {
 constructor({directory,limit,provider,fetchImpl=fetch}){
  if(!Number.isSafeInteger(limit)||limit<1)throw Error("Explicit positive request limit required");
  this.directory=path.resolve(directory);fs.mkdirSync(this.directory,{recursive:true});this.limit=limit;this.provider=provider;this.fetchImpl=fetchImpl;this.cases=new Map();this.requests=[];this.halted=false;this.failures=0;
  this.ledger=path.join(this.directory,"requests.jsonl");this.lock=this.ledger+".lock";
  if(fs.existsSync(this.ledger)&&fs.readFileSync(this.ledger,"utf8").trim())throw Error("Existing ledger retained; refusing implicit paid rerun");
  this.lockFd=fs.openSync(this.lock,"wx");
  if(fs.existsSync(this.ledger)&&fs.readFileSync(this.ledger,"utf8").trim()){fs.closeSync(this.lockFd);fs.unlinkSync(this.lock);throw Error("Existing paid ledger");}
  this.server=createServer((req,res)=>this.handle(req,res).catch(()=>{if(!res.headersSent)res.writeHead(500,{"content-type":"application/json"});res.end('{"error":{"message":"Benchmark proxy failed; no automatic replay"}}');}));
 }
 append(event){const fd=fs.openSync(this.ledger,"a");try{fs.writeSync(fd,JSON.stringify(event)+"\n");fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
 async listen(){await new Promise(resolve=>this.server.listen(0,"127.0.0.1",resolve));return this.server.address().port;}
 register(key,{limit,phase,instanceId,arm}){
  if(!/^[a-z0-9_.-]{1,150}$/.test(key)||this.cases.has(key)||!Number.isSafeInteger(limit)||limit<1)throw Error("Invalid or repeated case allocation");
  const token=randomUUID().replaceAll("-","");this.cases.set(key,{key,limit,phase,instanceId,arm,spent:0,active:0,token,closed:false});
  return{key,baseUrl:`http://127.0.0.1:${this.server.address().port}/${key}/${token}`,close:()=>{this.cases.get(key).closed=true;}};
 }
 summary(key){const rows=this.requests.filter(r=>!key||r.caseKey===key),successful=rows.filter(r=>r.status==="completed"),sum=k=>successful.reduce((n,r)=>n+(r.usage?.[k]??0),0),input=sum("prompt_tokens"),cache=sum("prompt_cache_hit_tokens"),output=sum("completion_tokens"),p=this.provider.pricing;
  return{requests:rows.length,completed:successful.length,unknownOrFailed:rows.length-successful.length,inputTokens:input,cacheHitTokens:cache,outputTokens:output,estimatedUsd:p?((input-cache)*p.input+cache*(p.cacheRead??p.input)+output*p.output)/1e6:null,remaining:this.limit-this.requests.length,limit:this.limit,automaticRetries:0,halted:this.halted};
 }
 async handle(req,res){
  const match=/^\/([a-z0-9_.-]+)\/([a-f0-9]{32})\/(?:v1\/)?chat\/completions$/.exec(new URL(req.url,"http://localhost").pathname),allocation=match&&this.cases.get(match[1]);
  if(req.method!=="POST"||!allocation||allocation.token!==match[2]){res.writeHead(404);res.end();return;}
  if(allocation.closed||this.halted||this.requests.length>=this.limit||allocation.spent>=allocation.limit){res.writeHead(429,{"content-type":"application/json"});res.end('{"error":{"message":"Frozen benchmark request budget exhausted; no retry"}}');return;}
  let size=0;const chunks=[];for await(const c of req){size+=c.length;if(size>8*1024*1024){res.writeHead(413);res.end();return;}chunks.push(c);}let payload;try{payload=JSON.parse(Buffer.concat(chunks));}catch{res.writeHead(400);res.end();return;}
  // Recheck after reading the body: other requests may have reserved the remaining slots.
  if(allocation.closed||this.halted||this.requests.length>=this.limit||allocation.spent>=allocation.limit){res.writeHead(429,{"content-type":"application/json"});res.end('{"error":{"message":"Benchmark budget exhausted"}}');return;}
  payload.model=this.provider.modelId;payload.temperature=0;payload.thinking={type:"disabled"};
  const metadata=name=>/^[A-Za-z0-9_-]{1,100}$/.test(String(req.headers[name]??""))?String(req.headers[name]):undefined;
  const sequence=this.requests.length+1,start=performance.now(),row={sequence,caseKey:allocation.key,instanceId:allocation.instanceId,arm:allocation.arm,phase:allocation.phase,status:"reserved",startedAt:new Date().toISOString(),appModelRequestId:metadata("x-swe-model-request-id"),appRunId:metadata("x-swe-run-id"),role:metadata("x-swe-role"),inputBytes:Buffer.byteLength(JSON.stringify(payload)),schemaBytes:Buffer.byteLength(JSON.stringify(payload.tools??[])),toolNames:(payload.tools??[]).map(t=>t.function?.name??t.name),maxOutputTokens:payload.max_tokens??payload.max_completion_tokens};
  this.append({type:"reserved",...row,payloadHash:createHash("sha256").update(JSON.stringify(payload)).digest("hex")});this.requests.push(row);allocation.spent++;allocation.active++;
  const controller=new AbortController(),abort=()=>{if(!res.writableEnded)controller.abort();};res.once("close",abort);const timer=setTimeout(()=>controller.abort(),180000);
  let finalUsage=false,finishSeen=false,doneSeen=false;
  const validUsage=()=>Number.isFinite(row.usage?.prompt_tokens)&&Number.isFinite(row.usage?.completion_tokens);
  try{
   const upstream=await this.fetchImpl(this.provider.endpoint,{method:"POST",headers:{authorization:"Bearer "+this.provider.key,"content-type":"application/json"},body:JSON.stringify(payload),signal:controller.signal,redirect:"error"});row.httpStatus=upstream.status;
   if(!upstream.ok){await upstream.body?.cancel();row.status="provider_error";if([401,402,403].includes(upstream.status))this.halted=true;throw Error("PROVIDER_HTTP_"+upstream.status);}
   res.writeHead(200,{"content-type":upstream.headers.get("content-type")??"application/json","cache-control":"no-store"});
   const decoder=new TextDecoder();let pending="",plain="",received=0;
   const observe=value=>{finishSeen||=!!value?.choices?.some(c=>c.finish_reason);if(value?.usage){row.usage=value.usage;finalUsage=validUsage()&&(!payload.stream||finishSeen);}if(value?.model)row.returnedModel=String(value.model).slice(0,100);};
   const lineEvent=line=>{if(!line.startsWith("data:"))return;const text=line.slice(5).trim();if(text==="[DONE]"){doneSeen=true;finalUsage||=validUsage();return;}try{observe(JSON.parse(text));}catch{}};
   for await(const chunk of upstream.body??[]){received+=chunk.length;if(received>32*1024*1024)throw Error("RESPONSE_LIMIT");const text=decoder.decode(chunk,{stream:true});pending+=text;if(!payload.stream)plain+=text;let at;while((at=pending.indexOf("\n"))>=0){const line=pending.slice(0,at);pending=pending.slice(at+1);lineEvent(line);}if(pending.length>2000000)throw Error("EVENT_LIMIT");res.write(chunk);}
   pending+=decoder.decode();if(payload.stream)lineEvent(pending);else try{observe(JSON.parse(plain));}catch{}
   row.status=validUsage()?"completed":"unknown_usage";this.failures=0;res.end();
  }catch(error){if(error.name==="AbortError"&&finalUsage){row.status="completed";row.clientClosedAfterFinalReceipt=true;this.failures=0;}else{if(row.status==="reserved")row.status="transport_unknown";row.errorCode=/^PROVIDER_HTTP_\d+$/.test(error.message)?error.message:error.name;if(++this.failures>=2)this.halted=true;}if(!res.headersSent){res.writeHead(502,{"content-type":"application/json"});res.end('{"error":{"message":"Provider request did not finish; no automatic replay"}}');}else res.destroy();}
  finally{clearTimeout(timer);res.removeListener("close",abort);row.finalUsageReceipt=finalUsage;row.finishSeen=finishSeen;row.doneSeen=doneSeen;row.elapsedMs=performance.now()-start;allocation.active--;this.append({type:"settled",...row});fs.writeFileSync(path.join(this.directory,"meter-summary.json"),JSON.stringify(this.summary(),null,2)+"\n");}
 }
 async settle(key,timeoutMs=5000){const at=Date.now();while((this.cases.get(key)?.active??0)>0&&Date.now()-at<timeoutMs)await new Promise(r=>setTimeout(r,50));}
 async close(){this.server.closeAllConnections();await new Promise(resolve=>this.server.close(resolve));fs.closeSync(this.lockFd);fs.unlinkSync(this.lock);}
}
