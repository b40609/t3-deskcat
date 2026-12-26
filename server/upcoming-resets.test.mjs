import test from "node:test";
import assert from "node:assert/strict";
import { deadline, fromPosts, fromBackup, ResetSources } from "./reset-sources.mjs";
import { buildQuota } from "./quota-smart.mjs";

const sec = s => Date.parse(s)/1000;
const hour = 3600, by = sec("2026-12-27T08:00:00+08:00"), now=by-20*hour;
const url="https://x.com/thsottiaux/status/2136595292728484104";
const raw = { status:"pending", reset_type:"full", scheduled_for:"2026-12-27T00:00:00Z",tweet_url:url,
  text:"Second reset landing tomorrow by 4pm PST.", observed_at:"2026-12-26T19:00:00Z" };
const parsed = fromBackup({scheduled_reset:raw});
const source = (item=parsed,status="ok")=>({codex:{status,item}});
const win = (label,remainingPercent,resetAt)=>({label,remainingPercent,resetAt});
function run(t=now,prev=null,rem=90,sources=source(),extra={},allow=true) {
  return buildQuota([{provider:"codex",id:"codex:a",name:"secret",displayName:"A",status:"ok",updatedAt:t,
    primaryWindows:[win("5h",80,by+hour),win("Wk",rem,by+72*hour)],...extra}],prev,t,0,sources,allow);
}

test("PST/PDT, tomorrow uses posting day, 12am/pm, fall-through to uncertain",()=>{
  assert.equal(parsed.latest_by,by);
  assert.equal(deadline(raw.text,sec("2026-12-26T07:50:00Z")),by);
  assert.equal(deadline("tomorrow by 4pm PDT",sec("2026-06-30T20:00:00Z")),sec("2026-07-02T07:00:00+08:00"));
  assert.equal(deadline("tomorrow by 12am PST",now),sec("2026-12-26T08:00:00Z"));
  assert.equal(deadline("today by 12:30pm PST",sec("2026-12-25T19:00:00Z")),sec("2026-12-25T20:30:00Z"));
  for(const text of ["tomorrow","tomorrow by 14pm PST","maybe tomorrow by 4pm PST","tomorrow by 4pm","tomorrow by 4pm PST?"]) {
    assert.equal(deadline(text,now),null);
  }
});

test("backup link allowlist, no forecast/banked, unknown time retains original and does not alert",()=>{
  assert.throws(()=>fromBackup({scheduled_reset:{...raw,tweet_url:"https://x.com/evil/status/2136595292728484104"}}));
  assert.throws(()=>fromBackup({forecast:{}}));
  for(const s of [null,{status:"cancelled"},{status:"expired"},{reset_type:"banked"}])
    assert.equal(fromBackup({scheduled_reset:s}),null);
  const ambiguous=fromBackup({scheduled_reset:{...raw,scheduled_for:"2026-12-28T12:00:00Z"}});
  const q=run(now,null,81,source(ambiguous));
  assert.match(q.view.notices[0].text,/待確認.*Second reset/);
  assert.equal(q.alerts.length,0);
  assert.equal(q.doc.accounts[0].weeklyReserve,5);
  assert.equal(q.view.notices[0].url,url);
  assert.equal(JSON.stringify(q.doc).includes("secret"),false);
});

test("announced discovery and 12/3/1 hours once after restart, skipped stages coalesce",()=>{
  let prev;
  for(const h of [20,12,3,1]){
    const t=by-h*hour;
    const q=run(t,prev);
    assert.equal(q.alerts.length,1);
    assert.match(q.alerts[0].join(" "),/Codex A 週額度.*最晚 12\/27 08:00，可能更早.*備援來源.*90%.*重活.*未確認/);
    assert.equal(q.doc.accounts[0].weeklyReserve,2);
    prev=JSON.parse(JSON.stringify(q.doc));
    assert.equal(run(t+30,prev).alerts.length,0);
  }
  assert.equal(run(by-2*hour).alerts.length,1);
  assert.equal(run(by-hour,run().doc,12).alerts.length,0);
  assert.equal(run(by-hour,{reminders:{minRemaining:95},reminded:run().doc.reminded},90).alerts.length,0);
  const muted=run(now,null,75,source(),{},false);
  assert.equal(muted.alerts.length,0);
  assert.equal(run(now+30,muted.doc,75).alerts.length,1);
});

test("cancel, reschedule, failed read, and account-only confirmation",()=>{
  const first=run();
  const moved=run(now+30,first.doc,90,source({...parsed,latest_by:by+hour}));
  assert.equal(moved.alerts.length,1);
  assert.equal(moved.doc.upcoming_resets.find(r=>r.kind==="announced").latest_by,by+hour);
  assert.equal(run(now+60,moved.doc,90,source(null)).view.notices.length,0);
  const failed=run(now,null,90,source(parsed,"讀不到"));
  assert.match(failed.view.errors,/讀不到/);
  assert.equal(failed.alerts.length,0);
  assert.equal(failed.doc.accounts[0].weeklyReserve,5);
  const landed=run(now+600,first.doc,100);
  assert.equal(landed.events.length,1);
  assert.equal(landed.view.notices.length,0);
  assert.equal(landed.doc.accounts[0].weeklyReserve,5);
  const unseen=run(now+600,first.doc,100,source(),{id:"codex:b"});
  assert.equal(unseen.view.notices.length,1);
});

test("scheduled Gemini and 3P separate, week 24h/6h, short countdown opt-in, stale excluded",()=>{
  const go=(t,p,extra={})=>run(t,p,80,{}, {provider:"antigravity",id:"ag:1",
    primaryWindows:[win("5h",72,by-19*hour),win("Wk",80,by)],
    extraWindows:[win("3P Wk",40,by),win("3P 5h",30,by-19*hour)],...extra});
  const a=go(by-24*hour);
  assert.equal(a.alerts.length,2);
  assert.equal(a.doc.upcoming_resets.length,4);
  assert.match(a.view.summary,/5 小時 0 分.*72%/);
  assert.equal(go(by-23*hour,a.doc).alerts.length,0);
  assert.equal(go(by-6*hour,a.doc).alerts.length,2);
  assert.equal(go(now,{reminders:{shortHours:[1],weeklyHours:[]}}).alerts.length,2);
  assert.equal(go(now,null,{status:"stale"}).doc.upcoming_resets.length,0);
  assert.equal(go(now,null,{status:"error"}).alerts.length,0);
});

test("unannounced distant window and Claude reserve stay intact, high unused weekly wins",()=>{
  const claude=run(now,null,90,{claude:{item:parsed,status:"ok"}},{provider:"claude",id:"claude:1"});
  assert.equal(claude.doc.accounts[0].weeklyReserve,10);
  const accounts=[15,95].map((n,i)=>({provider:"codex",name:"A",id:"codex:"+i,status:"ok",updatedAt:now,
    primaryWindows:[win("5h",80,now+1200),win("Wk",n,by+200000)]}));
  const result=buildQuota(accounts,null,now,0,source());
  assert.equal(result.doc.recommendations.heavy[0].accountId,"codex:1");
  assert.equal(result.alerts.length,2);
  assert.equal(run(now,null,90,source(null)).doc.accounts[0].weeklyReserve,5);
});

test("public post source, independent backoff, cancelled or expired backup disappears",async()=>{
  const posts=[{url,posted:"2026-12-25T22:49:48Z",text:raw.text}];
  assert.equal(fromPosts("codex",posts,now).latest_by,by);
  assert.equal(fromPosts("codex",[{...posts[0],text:"reset cancelled"}],now),null);
  let tries=0, backups=0;
  const reader=new ResetSources(null,async()=>{tries++;throw Error("HTTP 403")},async()=>{backups++;return parsed});
  const providers=new Set(["codex","antigravity"]);
  await reader.refresh(providers,now);
  await reader.refresh(providers,now+30);
  assert.deepEqual([tries,backups],[2,1]);
  assert.equal(reader.view(now).codex.item.latest_by,by);
  assert.equal(reader.view(now).antigravity.status,"讀不到");
  await reader.refresh(providers,now+1200);
  assert.deepEqual([tries,backups],[2,2]);
  assert.equal(reader.view(by).codex.item,null);
  reader.fallback=async()=>null;
  await reader.refresh(providers,now+2400);
  assert.equal(reader.view(now+2400).codex.item,null);
});
