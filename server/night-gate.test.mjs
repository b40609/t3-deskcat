import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildQuota } from "./quota-smart.mjs";

const script = fileURLToPath(new URL("../scripts/night-gate.mjs",import.meta.url));
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),"deskcat-gate-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,"t3-deskcat"), state=join(dir,"night-gate");
  mkdirSync(state,{recursive:true});
  const now=Math.floor(Date.now()/1000);
  const rows=["a","b"].map((id,i)=>({
    provider:"codex",id:"codex:"+id,status:"ok",activeGpt:0,updatedAt:now-30,
    primaryWindows:["5h","Wk"].map((label,n)=>({label,remainingPercent:i?50:[65,55][n],resetAt:now+3600})),
  }));
  const q=buildQuota(rows,null,now,0).doc;
  const v={schemaVersion:1,producer:"deskcat-web",generatedAt:now,accounts:rows.map(a=>({
    accountId:a.id,canonicalId:"profile-"+a.id,sourceKind:"t3",bindings:{t3InstanceId:"instance-"+a.id},
    updatedAt:a.updatedAt,provider:a.provider,status:"ok",usable:true,stale:false,
    windows:a.primaryWindows.map(w=>({label:w.label,remainingPercent:w.remainingPercent,
      usedPercent:100-w.remainingPercent,isPrimary:true,resetsAt:w.resetAt})),
  }))};
  const pin=i=>({id:rows[i].id,instance:v.accounts[i].bindings.t3InstanceId,identity:q.accounts[i].identity});
  const job={id:"report-01",model:"gpt-6.3-astra high",approved:true,readOnly:true,state:"ready",from:now-10,until:now+600,
    target:pin(0),reserve:pin(1),independentAccountsVerified:true};
  const write=()=>{
    for(const [path,data] of [[join(state,"approval.json"),job],[join(dir,"quota.json"),q],[join(dir,"quota_v1.json"),v]])
      writeFileSync(path,JSON.stringify(data));
  };
  function run(id="report-01",instance="instance-codex:a",appdata=root,options=[],args=["gpt-6.3-astra high"]) {
    return new Promise((resolve,reject)=>{
      const p=spawn(process.execPath,[...options,script,id,instance,...args],{env:{APPDATA:appdata},windowsHide:true});
      let reason="";
      p.stderr.on("data",d=>reason+=d);
      p.on("error",reject);
      p.on("close",code=>resolve([code,reason.trim()]));
    });
  }
  const logs=()=>readFileSync(join(state,"decisions.jsonl"),"utf8").trim().split("\n").map(s=>JSON.parse(s).reason);
  const remaining=(i,n,p)=>{
    q.accounts[i].windows[n].remainingPercent=v.accounts[i].windows[n].remainingPercent=p;
    v.accounts[i].windows[n].usedPercent=100-p;
  };
  return {state,dir,now,job,q,v,write,run,logs,remaining};
}

const cases=[
  ["weekly reset past seven days","reserve-window-unknown",f=>{
    f.q.accounts[1].windows[1].resetAt=f.v.accounts[1].windows[1].resetsAt=f.now+7*86400+1;
  }],
  ["reserve week missing used","reserve-window-unknown",f=>delete f.v.accounts[1].windows[1].usedPercent],
  ["global work with no assigned instance","load",f=>f.q.runningGpt=1],
  ["model absent from approval","not-approved",f=>delete f.job.model],
  ["approval model differs","not-approved",f=>f.job.model="other"],
  ["expired milliseconds in both files","target-window-unknown",f=>{
    f.q.accounts[0].windows[0].resetAt=f.v.accounts[0].windows[0].resetsAt=(f.now-60)*1000;
  }],
  ["90 left and 100 used","target-window-unknown",f=>{
    f.remaining(0,0,90);
    f.v.accounts[0].windows[0].usedPercent=100;
  }],
  ["global zero but another account runs two","load",f=>{
    f.q.accounts.push({...f.q.accounts[0],accountId:"codex:c",identity:"c",activeGpt:2});
    f.v.accounts.push({...f.v.accounts[0],accountId:"codex:c",canonicalId:"c",bindings:{t3InstanceId:"c"}});
  }],
  ["unapproved","not-approved",f=>f.job.approved=false],
  ["write permission","not-approved",f=>f.job.readOnly=false],
  ["wrong job","not-approved",f=>f.job.id="other"],
  ["wrong scheduled instance","not-approved",f=>f.job.target.instance="other"],
  ["running","not-ready",f=>f.job.state="running"],
  ["done","not-ready",f=>f.job.state="done"],
  ["unknown state","not-ready",f=>delete f.job.state],
  ["too early","outside-window",f=>f.job.from+=120],
  ["expired","outside-window",f=>f.job.until=f.now],
  ["overlong","outside-window",f=>f.job.until+=28800],
  ["unverified subscriptions","reserve-unverified",f=>delete f.job.independentAccountsVerified],
  ["same account","reserve-unverified",f=>f.job.reserve=f.job.target],
  ["stale snapshot","snapshot-stale",f=>f.q.generatedAt-=301],
  ["future contract","snapshot-stale",f=>f.v.generatedAt+=600],
  ["out of sync","snapshot-stale",f=>f.v.generatedAt-=31],
  ["unknown schema","snapshot-stale",f=>f.v.schemaVersion=2],
  ["missing load","load",f=>f.q.runningGpt=null],
  ["at cap","load",f=>f.q.runningGpt=2],
  ["invalid cost","cost-unknown",f=>f.q.estimatedCost5hWeekly={heavy:[0,0]}],
  ["changed binding","target-identity",f=>f.v.accounts[0].bindings.t3InstanceId="new"],
  ["changed login fingerprint","target-identity",f=>f.job.target.identity="other"],
  ["duplicate profile","target-identity",f=>f.v.accounts[1].canonicalId=f.v.accounts[0].canonicalId],
  ["ambiguous row","target-identity",f=>f.q.accounts.push(f.q.accounts[0])],
  ["busy","target-busy-or-unknown",f=>f.q.accounts[0].activeGpt=1],
  ["unknown load","reserve-busy-or-unknown",f=>f.q.accounts[1].activeGpt=null],
  ["blocked","target-blocked",f=>f.q.accounts[0].blockReason="limit"],
  ["unconfirmed","target-blocked",f=>f.q.accounts[0].awaitingConfirmation=true],
  ["backoff","reserve-blocked",f=>f.v.accounts[1].backoffUntil=f.now+120],
  ["stale account","target-stale",f=>f.q.accounts[0].readAt=f.v.accounts[0].updatedAt=f.now-1201],
  ["missing weekly","target-window-unknown",f=>f.q.accounts[0].windows.pop()],
  ["duplicate short","target-window-unknown",f=>f.q.accounts[0].windows.push(f.q.accounts[0].windows[0])],
  ["expired window","target-window-unknown",f=>f.q.accounts[0].windows[0].resetAt=f.v.accounts[0].windows[0].resetsAt=f.now],
  ["disagree","target-window-unknown",f=>f.v.accounts[0].windows[1].remainingPercent++],
  ["invalid percent","target-window-unknown",f=>f.remaining(0,1,101)],
  ["short","target-low-5h",f=>f.remaining(0,0,64)],
  ["weekly despite forecast","target-low-Wk",f=>{f.remaining(0,1,54);f.q.accounts[0].announcedBy=f.now+1;}],
  ["higher reserve","target-low-Wk",f=>f.q.accounts[0].weeklyReserve=51],
  ["no spare short","reserve-low-5h",f=>f.remaining(1,0,49)],
  ["no spare weekly","reserve-low-Wk",f=>f.remaining(1,1,49)],
  ["no recommendation","not-recommended",f=>f.q.recommendations.heavy=[]],
  ["different model","not-recommended",f=>f.q.recommendations.heavy[0].model="other"],
  ["missing input","data-unreadable",f=>delete f.q.accounts],
];
for (const [name,reason,edit] of cases) test("night gate skips: "+name,async t=>{
  const f=fixture(t);
  edit(f);
  f.write();
  assert.deepEqual(await f.run(),[1,reason]);
  assert.deepEqual(f.logs(),[reason]);
});

test("night gate rejects an unapproved model even when CLI and approval agree",async t=>{
  const f=fixture(t);
  f.job.model="different-model";
  f.write();
  assert.deepEqual(await f.run(undefined,undefined,undefined,[],[f.job.model]),[1,"not-approved"]);
});

test("CLI model is mandatory and rejects trailing arguments",async t=>{
  const f=fixture(t);
  f.write();
  for(const args of [[],["other"],[f.job.model,"other"]])
    assert.deepEqual(await f.run(undefined,undefined,undefined,[],args),[1,"not-approved"]);
});

test("global count matches bound instances, while an unbound native profile mirrors the total",async t=>{
  const f=fixture(t);
  f.q.runningGpt=1;
  for(const id of ["c","native"]){
    const accountId="codex:"+id;
    f.q.accounts.push({...f.q.accounts[0],accountId,identity:id,activeGpt:1});
    f.v.accounts.push({...f.v.accounts[0],accountId,canonicalId:id,sourceKind:id==="c"?"t3":"native_cli",
      bindings:id==="c"?{t3InstanceId:id}:{}});
  }
  f.write();
  assert.deepEqual(await f.run(),[0,"allow"]);
});

test("night gate fails closed on missing approval, corrupt snapshot and missing AppData",async t=>{
  const f=fixture(t);
  assert.deepEqual(await f.run(),[1,"approval-unreadable"]);
  f.write();
  writeFileSync(join(f.dir,"quota.json"),"{");
  assert.deepEqual(await f.run(),[1,"data-unreadable"]);
  assert.deepEqual(await f.run(undefined,undefined,""),[1,"no-appdata"]);
  assert.deepEqual(f.logs(),["approval-unreadable","data-unreadable"]);
});

test("night gate at exact margins: concurrent processes, later duplicate and restart allow only once",async t=>{
  const f=fixture(t);
  f.write();
  const runs=await Promise.all([f.run(),f.run()]);
  assert.deepEqual(runs.sort(),[[0,"allow"],[1,"already-claimed"]]);
  assert.deepEqual(await f.run(),[1,"already-claimed"]);
  assert.deepEqual(f.logs().sort(),["allow","already-claimed","already-claimed"]);
});

test("night gate never grants permission when it cannot record the decision",async t=>{
  const f=fixture(t);
  f.write();
  mkdirSync(join(f.state,"decisions.jsonl"));
  assert.deepEqual(await f.run(),[1,"log-unavailable"]);
  assert.ok(readFileSync(join(f.state,"claim-report-01.json"),"utf8").includes("report-01"));
});

test("night gate records an exclusive write failure without authorizing the run",async t=>{
  const f=fixture(t);
  f.write();
  // Simulate a disk rejecting only the claim. Portable across Windows and Linux.
  const mock=`import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    const write=fs.writeFileSync;
    fs.writeFileSync=(path,data,opts)=>{
      if(opts?.flag==="wx") throw Error("disk full");
      return write(path,data,opts);
    };
    syncBuiltinESMExports();`;
  assert.deepEqual(await f.run(undefined,undefined,undefined,["--import","data:text/javascript,"+encodeURIComponent(mock)]),
    [1,"claim-unavailable"]);
  assert.deepEqual(f.logs(),["claim-unavailable"]);
});
