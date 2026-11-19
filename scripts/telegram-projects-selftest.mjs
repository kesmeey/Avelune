import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, renameSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TelegramProjects, TelegramProjectError } from "../src/telegram-projects.ts";
import { loadConfig } from "../src/config.ts";
import { writeFileSync } from "node:fs";

function fixture(t) {
  const tempRoot = realpathSync(os.tmpdir());
  const parent = mkdtempSync(path.join(tempRoot, "tg-projects-"));
  t.after(() => {
    const resolved = realpathSync(parent);
    assert.equal(path.dirname(resolved), tempRoot);
    assert(path.basename(resolved).startsWith("tg-projects-"));
    rmSync(resolved, { recursive: true, force: true });
  });
  const root = path.join(parent, "controller"), workspace = path.join(root, "workspace");
  const blog = path.join(parent, "blog with spaces"), other = path.join(parent, "other");
  for (const directory of [workspace, blog, other, path.join(root,"data"), path.join(root,"memory")])
    mkdirSync(directory, { recursive: true });
  return { parent, root, workspace, blog, other };
}

test("configured projects preserve the default, deduplicate roots and route quoted roots with spaces", t => {
  const { root, workspace, blog } = fixture(t);
  const projects = new TelegramProjects(root,"workspace",[blog,workspace]);
  assert.equal(projects.projects.length,2);
  assert.equal(projects.projects[0].path,workspace);
  assert.equal(projects.find("2").path,blog);
  assert.equal(projects.find('"'+blog+'"').path,blog);
  assert.equal(projects.fromText(blog+"\n看看这里有什么").path,blog);
  assert.equal(projects.fromText('"'+blog+'" 看看这里有什么').path,blog);
  assert.equal(projects.fromText(blog+" 看看这里有什么").path,blog);
  assert.equal(projects.fromText("继续检查"),undefined);
  assert.equal(projects.find("3"),undefined);
});

test("routing uses the most specific root and never accepts adjacent or traversal paths", t => {
  const { root, workspace, blog, other } = fixture(t);
  const nested = path.join(blog,"nested");
  mkdirSync(nested);
  const projects = new TelegramProjects(root,workspace,[blog,nested]);
  assert.equal(projects.fromText('"'+path.join(nested,"file.ts")+'" 检查').path,nested);
  for (const candidate of [other,blog+"-adjacent",path.join(blog,"..","other")])
    assert.throws(()=>projects.fromText('"'+candidate+'" 检查'),TelegramProjectError);
  assert.throws(()=>projects.fromText(other+"\n检查"),TelegramProjectError);
  assert.throws(()=>projects.fromText("D:\\not-authorized-telegram-project\\file.ts\n检查"),TelegramProjectError);
});

test("junction escapes and replacement of configured roots fail closed", t => {
  const { root, workspace, blog, other } = fixture(t);
  const projects = new TelegramProjects(root,workspace,[blog]);
  const link = path.join(blog,"linked-outside");
  symlinkSync(other,link,process.platform==="win32"?"junction":"dir");
  assert.throws(()=>projects.fromText('"'+link+'" 检查'),TelegramProjectError);
  renameSync(blog,blog+"-old");
  symlinkSync(other,blog,process.platform==="win32"?"junction":"dir");
  assert.throws(()=>projects.assertCurrent(projects.projects[1]),TelegramProjectError);
});

test("controller data, controller ancestors and nonexistent directories cannot become authorized roots", t => {
  const { parent, root, workspace } = fixture(t);
  for (const candidate of [root,parent,path.join(root,"data"),path.join(root,"memory"),path.join(parent,"missing")])
    assert.throws(()=>new TelegramProjects(root,workspace,[candidate]),TelegramProjectError);
});

test("additional project configuration has bounded strings and rejects unknown fields", t => {
  const { parent, blog } = fixture(t), configFile = path.join(parent,"config.json");
  const base={agent:{userId:"fixture"},gui:{host:"127.0.0.1"},pi:{command:"node",args:[]},
    telegramBridge:{enabled:true,userId:"123456",projectPath:"workspace",additionalProjectPaths:[blog]}};
  const read=value=>{writeFileSync(configFile,JSON.stringify(value));return loadConfig(configFile);};
  assert.deepEqual(read(base).telegramBridge.additionalProjectPaths,[blog]);
  for (const value of ["not-an-array",[""],[null],Array(16).fill(blog),["a\0b"],["x".repeat(4097)]])
    assert.throws(()=>read({...base,telegramBridge:{...base.telegramBridge,additionalProjectPaths:value}}));
  assert.throws(()=>read({...base,telegramBridge:{...base.telegramBridge,unrecognized:[blog]}}),/未知字段/u);
});
