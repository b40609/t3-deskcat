import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { buildQuota, gptCount } from "./quota-smart.mjs";
import { codexBlock } from "./providers.mjs";

test("notification launcher actually reaches PowerShell without showing a notification",()=>{
  const src=readFileSync(new URL("./index.mjs",import.meta.url),"utf8");
  const fn=src.slice(src.indexOf("function sendDesktopNotification("),src.indexOf("const resetSources"));
  let launch;
  const spawn=(exe,args,options)=>{launch={exe,args,options};return {unref(){},on(){return this},once(){return this}}};
  Function("platform","join","REPO_ROOT","spawn","logLine",fn+';sendDesktopNotification("DeskCat 測試","DeskCat 測試")')(
    ()=>"win32",join,process.cwd(),spawn,assert.fail);
  const {exe,args,options}=launch;
  assert.equal(options.windowsHide,true);
  assert.match(exe,/powershell\.exe$/i);
  assert.notEqual(options.detached,true);
  assert.match(args.at(-1),/Application\]::Run/);
  if(process.platform==="win32"){
    const dry=[...args.slice(0,-1),"exit 37"];
    const res=spawnSync(exe,dry,{...options,timeout:12000});
    assert.equal(res.status,37,"conhost may return 0 without starting PowerShell");
  }
});

const now=1798257600;
const account=id=>({id:"codex:"+id,name:id,displayName:id,provider:"codex",status:"ok",updatedAt:now,
 primaryWindows:[{label:"5h",remainingPercent:90,resetAt:now+3600},{label:"Wk",remainingPercent:95,resetAt:now+7200}]});
test("at 3 or 4 GPT on one account only the other account can add work",()=>{
 for(const n of [3,4]){
  const q=buildQuota([{...account("a"),activeGpt:n},{...account("b"),activeGpt:2}],null,now,n+2);
  assert.deepEqual(q.doc.recommendations.heavy.map(c=>c.accountId),["codex:b"]);
  assert.doesNotMatch(q.alerts.find(([title])=>title.includes(" a "))[1],/加派/);
  assert.match(q.alerts.find(([title])=>title.includes(" b "))[1],/加派/);
  assert.equal(buildQuota([account("a")],null,now,n).doc.recommendations.heavy.length,0);
 }
});

test("attribute GPT by instance and count unassigned tasks conservatively",()=>{
 const room={present:true,schema_version:2,running_complete:true,generated_at:new Date(now*1000).toISOString(),
 running:["a","a","a","b",""].map(provider_instance_id=>({provider_instance_id,model:"gpt-6.3-astra"}))};
 assert.equal(gptCount(room,now,"a"),4);
 assert.equal(gptCount(room,now,"b"),2);
 assert.equal(gptCount(room,now),5);
});

test("workspace depletion overrides a positive weekly balance, even after a short reset",()=>{
 const credits={hasCredits:false,unlimited:false,balance:"0"};
 assert.equal(codexBlock({credits}),null);
 for(const limits of [{credits,rateLimitReachedType:"workspace_owner_credits_depleted"},
   {rate_limit_reached_type:"workspace_owner_credits_depleted"},{spendControlReached:true},{limit_reached:true},{allowed:false}]){
  const a={...account("a"),dispatchBlock:codexBlock(limits)};
  const q=buildQuota([a],null,now,2);
  assert.equal(q.doc.accounts[0].status,"目前不能派");
  assert.equal(q.doc.accounts[0].resumeAt,null);
  assert.equal(q.doc.recommendations.heavy.length,0);
  assert.equal(q.doc.recommendations.reviewByAuthor.claude.length,0);
  assert.match(q.view.blocked[0],/目前不能派.*不知道/);
  assert.doesNotMatch(JSON.stringify(q.alerts),/加派/);
 }
});
test("5h exhaustion shows window time without promising credit recovery",()=>{
 const a=account("a");a.primaryWindows[0].remainingPercent=0;
 const q=buildQuota([a],null,now,0);
 assert.equal(q.doc.accounts[0].status,"目前不能派");
 assert.match(q.view.blocked[0],/5h.*重置/);
 assert.equal(q.doc.recommendations.heavy.length,0);
});
