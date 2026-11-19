import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const exec = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname,"..");
const BASE = path.join(ROOT,"bench","swe");
const sha = value => createHash("sha256").update(value).digest("hex");
function within(root,target){const relative=path.relative(path.resolve(root),path.resolve(target));return relative!==""&&!relative.startsWith("..")&&!path.isAbsolute(relative);}
async function run(command,args,options={}){const result=await exec(command,args,{encoding:"utf8",windowsHide:true,maxBuffer:32*1024*1024,timeout:180000,...options});return result.stdout.trim();}
const docker=(args,options)=>run("docker",["--context","desktop-linux",...args],options);
function checkFree(){const disks=Object.fromEntries(["C:\\","D:\\"].map(d=>[d,fs.statfsSync(d)]));if(disks["C:\\"].bavail*disks["C:\\"].bsize<12*1024**3)throw Error("C drive below 12 GiB reserve; no image operation started");if(disks["D:\\"].bavail*disks["D:\\"].bsize<10*1024**3)throw Error("D drive below 10 GiB reserve; no image operation started");}
function removeGit(root,current=root){for(const entry of fs.readdirSync(current,{withFileTypes:true})){const target=path.resolve(current,entry.name);if(!within(root,target))throw Error("Git cleanup escaped owned source cache");if(entry.name===".git")fs.rmSync(target,{recursive:true,force:true});else if(entry.isDirectory()&&!entry.isSymbolicLink())removeGit(root,target);}}
function sourceHash(root){const hash=createHash("sha256");function walk(current){for(const item of fs.readdirSync(current,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const file=path.join(current,item.name),relative=path.relative(root,file).replaceAll("\\","/");hash.update(relative+"\0");if(item.isSymbolicLink())hash.update(fs.readlinkSync(file));else if(item.isDirectory())walk(file);else hash.update(fs.readFileSync(file));}}walk(root);return hash.digest("hex");}

/** Prepare fresh task source and a common shell image; never pass gold/test metadata to the solver. */
export async function prepareSWEWorkspace({task,workspace,cacheRoot=path.join(BASE,"images")}){
  workspace=path.resolve(workspace);cacheRoot=path.resolve(cacheRoot);
  if(!within(BASE,workspace)||!within(BASE,cacheRoot)||within(workspace,cacheRoot)||within(cacheRoot,workspace)||workspace===cacheRoot)throw Error("Workspace/cache must be separate owned directories under bench/swe");
  const tasks=JSON.parse(fs.readFileSync(path.join(BASE,"tasks.json"),"utf8"));
  const canonical=tasks.find(row=>row.instance_id===task.instance_id);
  if(!canonical||canonical.image!==task.image||canonical.base_commit!==task.base_commit)throw Error("Task differs from frozen safe dataset");
  if(!/^[A-Za-z0-9_.-]+$/.test(task.instance_id)||!/^[a-f0-9]{40}$/.test(task.base_commit))throw Error("Unsafe task identity");
  if(fs.existsSync(workspace)&&fs.readdirSync(workspace).length)throw Error("Refusing to replace nonempty workspace");
  checkFree();
  const metadata=JSON.parse(fs.readFileSync(path.join(BASE,"image-manifest-metadata.json"),"utf8")).images.find(row=>row.instance_id===task.instance_id);
  if(!metadata?.available||!/^sha256:[a-f0-9]{64}$/.test(metadata.manifestDigest))throw Error("Pinned official image metadata unavailable");
  const repository=task.image.slice(0,task.image.lastIndexOf(":")),sourceImage=repository+"@"+metadata.manifestDigest;
  try{await docker(["image","inspect",sourceImage]);}catch{await docker(["pull",sourceImage],{timeout:900000});}
  checkFree();
  const cache=path.join(cacheRoot,"v2-preserve-build-artifacts",task.instance_id),source=path.join(cache,"source"),marker=path.join(cache,"source-provenance.json");fs.mkdirSync(cache,{recursive:true});
  if(!fs.existsSync(marker)){
    if(fs.existsSync(source)&&fs.readdirSync(source).length)throw Error("Incomplete source cache retained; inspect before retry");
    fs.mkdirSync(source,{recursive:true});
    const name="pa-swe-source-"+randomUUID().slice(0,12);let container;
    try{
      container=await docker(["create","--name",name,"--network","none","--cap-drop","ALL","--security-opt","no-new-privileges","--label","pa.swe.preparer=1",sourceImage,"tail","-f","/dev/null"]);
      await docker(["start",container]);
      await docker(["exec",container,"git","-C","/testbed","reset","--hard",task.base_commit]);
      // Keep setup-generated editable-install metadata/version files. They are
      // part of the official runnable base environment, not future issue answers.
      const head=await docker(["exec",container,"git","-C","/testbed","rev-parse","HEAD"]);
      if(head!==task.base_commit)throw Error("Official source is not the expected base commit");
      await docker(["cp",container+":/testbed/.",source],{timeout:300000});
      removeGit(source);
      fs.writeFileSync(marker,JSON.stringify({materializationVersion:2,instance_id:task.instance_id,sourceImage,baseCommit:task.base_commit,sourceSha256:sourceHash(source),originalGitHistoryRemoved:true,officialSetupArtifactsPreserved:true},null,2)+"\n");
    }finally{if(container)await docker(["rm","-f",container]).catch(()=>{});}
  }
  const provenance=JSON.parse(fs.readFileSync(marker,"utf8"));
  if(provenance.sourceImage!==sourceImage||provenance.baseCommit!==task.base_commit||provenance.sourceSha256!==sourceHash(source))throw Error("Source cache provenance changed");
  const dockerfile=`FROM ${sourceImage}\nUSER root\nRUN rm -rf /testbed /root/.cache /root/.gitconfig /root/.bash_history /root/repo_setup.sh /root/env_setup.sh /tmp/* && mkdir -p /testbed /project && chmod 0777 /testbed /project\nENV PATH=/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:$PATH HOME=/tmp PYTHONDONTWRITEBYTECODE=1\nWORKDIR /project\n`;
  const dockerfileHash=sha(dockerfile),shellImage="personal-agent-swe-shell:"+dockerfileHash.slice(0,20);
  try{await docker(["image","inspect",shellImage]);}catch{fs.writeFileSync(path.join(cache,"Dockerfile.shell"),dockerfile);await docker(["build","--network","none","--file",path.join(cache,"Dockerfile.shell"),"--tag",shellImage,cache],{timeout:600000});}
  checkFree();
  fs.mkdirSync(workspace,{recursive:true});fs.cpSync(source,workspace,{recursive:true,dereference:false});
  const hooks=path.join(cacheRoot,"empty-hooks");fs.mkdirSync(hooks,{recursive:true});
  const git=(args)=>run("git",["-C",workspace,"-c","core.autocrlf=false","-c","core.safecrlf=false","-c","core.hooksPath="+hooks,"-c","commit.gpgSign=false","-c","user.name=SWE-bench fixture","-c","user.email=swe-fixture@example.invalid",...args]);
  await git(["init"]);await git(["add","--force","--all"]);await git(["commit","--no-gpg-sign","-m","Sanitized SWE-bench base tree"]);
  const baselineCommit=await git(["rev-parse","HEAD"]);
  if(await git(["remote"]))throw Error("Fresh baseline unexpectedly has a remote");
  if(Number(await git(["rev-list","--count","HEAD"]))!==1)throw Error("Fresh baseline must contain one commit");
  const imageRecord=JSON.parse(await docker(["image","inspect",shellImage]));
  const result={shellImage,workspace,baseCommit:baselineCommit,provenance:{...provenance,officialBaseCommit:task.base_commit,sanitizedBaselineCommit:baselineCommit,shellDockerfileSha256:dockerfileHash,shellImageId:imageRecord[0].Id,originalTestbedRemovedFromShellImage:true,originalGitHistoryRemoved:true,createdAt:new Date().toISOString()}};
  fs.writeFileSync(path.join(cache,"last-preparation.json"),JSON.stringify(result,null,2)+"\n");
  return result;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const args=process.argv.slice(2),arg=n=>args[args.indexOf(n)+1],id=arg("--instance"),workspace=arg("--workspace"),output=arg("--prepare-output");
  if(!id||!workspace||!output)throw Error("--instance, --workspace and --prepare-output required");
  const task=JSON.parse(fs.readFileSync(path.join(BASE,"tasks.json"),"utf8")).find(row=>row.instance_id===id);if(!task)throw Error("Task not selected");
  const result=await prepareSWEWorkspace({task,workspace,cacheRoot:args.includes("--cache-root")?arg("--cache-root"):undefined});
  fs.mkdirSync(path.dirname(path.resolve(output)),{recursive:true});fs.writeFileSync(path.resolve(output),JSON.stringify(result,null,2)+"\n");console.log(JSON.stringify(result));
}
