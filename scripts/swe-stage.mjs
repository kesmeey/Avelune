import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";

const args=process.argv.slice(2),arg=n=>args.includes(n)?args[args.indexOf(n)+1]:undefined,source=path.resolve(arg("--source")??path.join(import.meta.dirname,"..")),destination=arg("--destination");
if(!destination||!path.isAbsolute(destination))throw Error("--destination must be an absolute new workspace path");
const target=path.resolve(destination);if(target===source||!path.relative(source,target).startsWith(".."))throw Error("Use a separate snapshot outside the source project");
if(fs.existsSync(target))throw Error("Snapshot destination already exists; no overwrite performed");
const published=path.join(source,"docs/benchmarks/swe-20261117"),local=path.join(source,"bench/swe"),data=fs.existsSync(path.join(published,"adapter-bundle.json"))?published:local;
const bundle=JSON.parse(fs.readFileSync(path.join(data,"adapter-bundle.json"),"utf8")),sha=bytes=>createHash("sha256").update(bytes).digest("hex");
for(const file of bundle.files){const current=sha(fs.readFileSync(path.join(source,file.path)));if(current!==file.beforeSha256&&current!==file.afterSha256)throw Error("Source no longer matches frozen adapter: "+file.path);}
fs.mkdirSync(target,{recursive:false});
for(const name of ["src","runtime","app","scripts"])fs.cpSync(path.join(source,name),path.join(target,name),{recursive:true});
fs.mkdirSync(path.join(target,"workspace/.pi"),{recursive:true});fs.cpSync(path.join(source,"workspace/.pi/extensions"),path.join(target,"workspace/.pi/extensions"),{recursive:true});
for(const name of ["package.json","package-lock.json","config.example.json","tsconfig.server.json"])fs.copyFileSync(path.join(source,name),path.join(target,name));
fs.symlinkSync(path.join(source,"node_modules"),path.join(target,"node_modules"),process.platform==="win32"?"junction":"dir");
for(const file of bundle.files){if(sha(file.text)!==file.afterSha256)throw Error("Adapter content differs");fs.writeFileSync(path.join(target,file.path),file.text);}
fs.mkdirSync(path.join(target,"bench/swe/runs"),{recursive:true});
for(const name of ["adapter-bundle.json","source-original.json","tasks.json","selection-policy.json","dataset-manifest.json","image-manifest-metadata.json"]){if(fs.existsSync(path.join(data,name)))fs.copyFileSync(path.join(data,name),path.join(target,"bench/swe",name));}
console.log(JSON.stringify({snapshot:target,source,productionSourceModified:false,requires:"Prepare pinned Python harness with swe-prepare.py, official grader preflight, then explicit approved request budget"}));
