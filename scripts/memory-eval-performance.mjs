import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { project,reportRoot,sha,save,freeze } from './memory-eval-dataset.mjs';
const arg=(name,fallback)=>{const at=process.argv.indexOf(name);return at<0?fallback:process.argv[at+1];};
const work=path.join(project,'bench/memory-optimization');
const vectorFile=path.join(work,'performance-vectors.json'), corpusFile=path.join(reportRoot,'performance-corpus.json');
const dataset=JSON.parse(fs.readFileSync(path.join(reportRoot,'dataset.json'),'utf8'));
const frozen=freeze(),model=JSON.parse(fs.readFileSync(path.join(project,'data/embedding-model.json'),'utf8'));
for(const file of model.files)if(sha(fs.readFileSync(path.join(project,'data/embedding-cache',model.model,model.revision,file.file)))!==file.sha256)throw Error('Model file hash differs');
const mode=arg('--mode','run');
const corpus=()=>({version:1,description:'Fixed synthetic performance corpus. First 12 answer facts, remaining rows are templated load records, not quality samples.',texts:[...dataset.groups.filter(g=>g.category==='semantic').map(g=>g.records[0].text),...Array.from({length:988},(_,i)=>`归档条目 ${i+1000}：文档资源 archive/item-${i+1000}.md 使用分类 ${i%37}，归属资料组 ${i%23}，数据校验批次 ${i+9000}。`)],queries:dataset.groups.filter(g=>g.category==='semantic').map(g=>g.queries[0].query)});
const stats=values=>{const s=values.toSorted((a,b)=>a-b);return{n:s.length,p50:s[Math.max(0,Math.ceil(s.length*.5)-1)]??null,p95:s[Math.max(0,Math.ceil(s.length*.95)-1)]??null,min:s[0]??null,max:s.at(-1)??null,mean:s.length?s.reduce((a,b)=>a+b,0)/s.length:null};};
function sourceManifest(root){return Object.fromEntries(fs.readdirSync(path.join(root,'src')).filter(n=>/^(?:memory-|preferences|embedding-|database|application-errors|policy|tool-http).*\.(?:ts|mjs)$/.test(n)).sort().map(n=>['src/'+n,sha(fs.readFileSync(path.join(root,'src',n)))]));}
async function prepare(){
 const c=corpus(),bytes=JSON.stringify(c,null,2)+'\n';
 if(fs.existsSync(corpusFile)&&fs.readFileSync(corpusFile,'utf8')!==bytes)throw Error('Corpus changed');
 if(!fs.existsSync(corpusFile)){fs.mkdirSync(path.dirname(corpusFile),{recursive:true});fs.writeFileSync(corpusFile,bytes,{flag:'wx'});}
 if(fs.existsSync(vectorFile)){const v=JSON.parse(fs.readFileSync(vectorFile,'utf8'));if(v.corpusSha256!==sha(bytes)||v.model!==model.model||v.revision!==model.revision)throw Error('Vector snapshot differs');return v;}
 const{EmbeddingService}=await import('../src/embedding-service.ts');const e=new EmbeddingService(path.join(project,'data/embedding-cache'),model.model,model.revision);const at=performance.now(),vectors=[];
 try{for(let offset=0;offset<c.texts.length;offset+=16){vectors.push(...await e.embed(c.texts.slice(offset,offset+16)));if(offset%160===0)console.log(JSON.stringify({preparingVectors:Math.min(offset+16,1000)}));}}
 finally{await e.close();}
 const result={version:1,createdAt:new Date().toISOString(),model:model.model,revision:model.revision,corpusSha256:sha(bytes),preparationMs:performance.now()-at,textSha256:c.texts.map(sha),vectors};save(vectorFile,result);return result;
}
async function worker(){
 const sourceRoot=path.resolve(arg('--source-root',project)),size=Number(arg('--size','100')),block=Number(arg('--block','0')),arm=arg('--arm','optimized'),output=path.resolve(arg('--output',path.join(reportRoot,'performance',`${arm}-${size}-${block}.json`)));
 if(![100,1000].includes(size)||!Number.isSafeInteger(block))throw Error('Invalid performance dimensions');if(fs.existsSync(output))throw Error('Output exists');
 const bytesBefore={script:sha(fs.readFileSync(import.meta.filename)),vectors:sha(fs.readFileSync(vectorFile)),corpus:sha(fs.readFileSync(corpusFile))};
 for(const key of['script','vectors','corpus'])if(arg('--'+key+'-sha',bytesBefore[key])!==bytesBefore[key])throw Error('Frozen '+key+' differs');
 const before=sourceManifest(sourceRoot),load=name=>import(pathToFileURL(path.join(sourceRoot,'src',name+'.ts')).href);
 const[{AppDatabase},{MemoryService},{MemoryIndex},{EmbeddingService}]=await Promise.all(['database','memory-service','memory-index','embedding-service'].map(load));
 const vectors=JSON.parse(fs.readFileSync(vectorFile,'utf8')),c=corpus();if(vectors.corpusSha256!==sha(fs.readFileSync(corpusFile))||vectors.model!==model.model||vectors.revision!==model.revision)throw Error('Performance vector metadata differs');
 if(vectors.vectors.length!==1000||c.texts.some((t,i)=>sha(t)!==vectors.textSha256[i]))throw Error('Performance vector contents differ');
 const parent=path.join(work,'performance-fixtures');fs.mkdirSync(parent,{recursive:true});const dir=fs.mkdtempSync(path.join(parent,arm+'-')),workspace=path.join(dir,'project');fs.mkdirSync(workspace);
 const db=new AppDatabase(path.join(dir,'state.sqlite')),memory=new MemoryService(db,'performance',()=> '2026-01-01T00:00:00.000Z'),embedding=new EmbeddingService(path.join(project,'data/embedding-cache'),model.model,model.revision);new MemoryIndex(db,memory,embedding);
 const ids=new Map();const at=performance.now();db.transaction(()=>{for(let i=0;i<size;i++){const row=memory.remember({kind:'project',projectPath:workspace,text:c.texts[i],sourceId:'fixed:'+i,validFrom:'2020-01-01'});ids.set(row.id,i);db.sql.prepare('INSERT INTO memory_vectors VALUES(?,?,?,?)').run(row.id,1,model.model+'@'+model.revision,JSON.stringify(vectors.vectors[i]));}db.sql.prepare("UPDATE memory_index_jobs SET status='completed'").run();});
 const seedingMs=performance.now()-at,rows=[];
 try{
  let start=performance.now();await memory.search(c.queries[0],workspace,3);const firstSearchMs=performance.now()-start;
  for(const query of c.queries)await memory.search(query,workspace,3);
  for(let round=0;round<2;round++)for(const[queryIndex,query]of c.queries.entries()){start=performance.now();const found=await memory.search(query,workspace,3);rows.push({round,queryIndex,latencyMs:performance.now()-start,results:found.map(r=>({ref:ids.get(r.id),body:r.body,version:r.version}))});}
  const unchanged=JSON.stringify(before)===JSON.stringify(sourceManifest(sourceRoot));if(!unchanged)throw Error('Source changed during performance run');
  const artifactsUnchanged=bytesBefore.script===sha(fs.readFileSync(import.meta.filename))&&bytesBefore.vectors===sha(fs.readFileSync(vectorFile))&&bytesBefore.corpus===sha(fs.readFileSync(corpusFile));if(!artifactsUnchanged)throw Error('Performance artifacts changed during worker');
  const result={version:1,arm,size,block,...frozen,sourceRoot,sourceManifest:before,sourceUnchanged:unchanged,artifactsUnchanged,scriptSha256:bytesBefore.script,vectorFileSha256:bytesBefore.vectors,corpusSha256:bytesBefore.corpus,model:model.model,modelRevision:model.revision,vectorPreparationMs:vectors.preparationMs,seedingMs,firstSearchMs,warmupQueries:12,measuredQueries:rows.length,warmMilliseconds:stats(rows.map(r=>r.latencyMs)),rows,environment:{node:process.version,platform:process.platform,arch:process.arch,cpu:os.cpus()[0]?.model,logicalCpus:os.cpus().length},paidRequests:0};save(output,result);console.log(JSON.stringify({arm,size,block,seedingMs,firstSearchMs,warm:result.warmMilliseconds}));
 }finally{await embedding.close();db.close();const rel=path.relative(parent,dir);if(rel.startsWith('..')||path.isAbsolute(rel))throw Error('Fixture escaped');fs.rmSync(dir,{recursive:true,force:true});}
}
async function run(){
 await prepare();const runId=arg('--run-id','formal'),outputRoot=path.join(reportRoot,'performance-'+runId);if(fs.existsSync(outputRoot))throw Error('Run folder already exists; select --run-id');fs.mkdirSync(outputRoot,{recursive:true});
 const artifactHashes={script:sha(fs.readFileSync(import.meta.filename)),vectors:sha(fs.readFileSync(vectorFile)),corpus:sha(fs.readFileSync(corpusFile))};
 const sourceRoots={baseline:path.resolve(arg('--baseline-root',path.join(work,'baseline'))),optimized:project},sourceHashes=Object.fromEntries(Object.entries(sourceRoots).map(([arm,root])=>[arm,sourceManifest(root)]));
 save(path.join(outputRoot,'frozen-inputs.json'),{...frozen,artifactHashes,sourceHashes});
 const rows=[];for(let block=0;block<3;block++)for(const arm of block%2?['optimized','baseline']:['baseline','optimized'])for(const size of[100,1000]){
  const sourceRoot=arm==='baseline'?path.resolve(arg('--baseline-root',path.join(work,'baseline'))):project,output=path.join(outputRoot,`${arm}-${size}-${block}.json`);
  if(JSON.stringify(sourceHashes[arm])!==JSON.stringify(sourceManifest(sourceRoot)))throw Error('Frozen source changed before worker');
  const code=await new Promise((resolve,reject)=>{const child=spawn(process.execPath,[import.meta.filename,'--mode','worker','--source-root',sourceRoot,'--arm',arm,'--size',String(size),'--block',String(block),'--output',output,...Object.entries(artifactHashes).flatMap(([key,value])=>['--'+key+'-sha',value])],{cwd:project,stdio:'inherit',windowsHide:true});child.once('error',reject);child.once('exit',resolve);});if(code!==0)throw Error('Performance worker failed: '+code);const item=JSON.parse(fs.readFileSync(output,'utf8'));if(JSON.stringify(item.sourceManifest)!==JSON.stringify(sourceHashes[arm]))throw Error('Source differs across blocks');rows.push(item);
 }
 const summary={};for(const size of[100,1000]){summary[size]={};for(const arm of['baseline','optimized']){const selected=rows.filter(r=>r.arm===arm&&r.size===size);summary[size][arm]={warmMilliseconds:stats(selected.flatMap(r=>r.rows.map(q=>q.latencyMs))),firstSearchMilliseconds:stats(selected.map(r=>r.firstSearchMs)),seedingMilliseconds:stats(selected.map(r=>r.seedingMs)),blocks:selected.map(r=>r.warmMilliseconds)};}}
 const result={version:1,...frozen,finishedAt:new Date().toISOString(),corpusSha256:sha(fs.readFileSync(corpusFile)),vectorFileSha256:sha(fs.readFileSync(vectorFile)),summary,pairedOutputsEqual:[100,1000].every(size=>{const a=rows.filter(r=>r.arm==='baseline'&&r.size===size).flatMap(r=>r.rows.map(q=>q.results));const b=rows.filter(r=>r.arm==='optimized'&&r.size===size).flatMap(r=>r.rows.map(q=>q.results));return JSON.stringify(a)===JSON.stringify(b);}),rows:rows.map(r=>({arm:r.arm,size:r.size,block:r.block,sourceManifest:r.sourceManifest,warmMilliseconds:r.warmMilliseconds,firstSearchMs:r.firstSearchMs,seedingMs:r.seedingMs})),paidRequests:0,limits:['Local synthetic workload; warm repeated query latency is not end-to-end Agent latency.','MemoryService remembers all texts and seed copies of shared real ONNX vectors; online index generation latency is measured only in separate vector preparation.','First searches include model worker startup; they are not mixed into warm P95.','No external load was intentionally run by this benchmark; operating system scheduling still varies.']};save(path.join(outputRoot,'summary.json'),result);console.log(JSON.stringify({summary,pairedOutputsEqual:result.pairedOutputsEqual,paidRequests:0}));
}
if(mode==='prepare')console.log(JSON.stringify({prepared:!!await prepare()}));else if(mode==='worker')await worker();else if(mode==='run')await run();else throw Error('Mode must be prepare, worker or run');
