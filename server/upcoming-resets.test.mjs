import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareRankableAccounts, selectHudPicks, selectRankedPicks } from "../shared/ranking.mjs";
import { deadline, fromBackup, fromGemini, ResetSources } from "./reset-sources.mjs";
import { buildQuota, gptCount, publishQuota } from "./quota-smart.mjs";
import { boundedWorkloadRead, WarRoomReader } from "./warroom.mjs";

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

test("backup link allowlist, no forecast/banked, unknown time retains original and alerts once",()=>{
  assert.throws(()=>fromBackup({scheduled_reset:{...raw,tweet_url:"https://x.com/evil/status/2136595292728484104"}}));
  assert.throws(()=>fromBackup({forecast:{}}));
  assert.equal(fromBackup({scheduled_reset:null}),null);
  for(const s of [{status:"cancelled"},{status:"expired"},{reset_type:"banked"}])
    assert.equal(fromBackup({scheduled_reset:s}),null);
  const ambiguous=fromBackup({scheduled_reset:{...raw,scheduled_for:"2026-12-28T12:00:00Z"}});
  const q=run(now,null,81,source(ambiguous));
  assert.match(q.view.notices[0].text,/待確認.*Second reset/);
  assert.equal(q.alerts.length,1);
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
    assert.equal(q.doc.accounts[0].weeklyReserve,5);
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

test("reschedule and failed read",()=>{
  const first=run();
  const moved=run(now+30,first.doc,90,source({...parsed,latest_by:by+hour}));
  assert.equal(moved.alerts.length,1);
  assert.equal(moved.doc.upcoming_resets.find(r=>r.kind==="announced").latest_by,by+hour);
  assert.equal(run(now+60,moved.doc,90,source(null)).view.notices.length,0);
  const failed=run(now,null,90,source(parsed,"讀不到"));
  assert.match(failed.view.errors,/讀不到/);
  assert.equal(failed.alerts.length,1);
  assert.equal(failed.doc.accounts[0].weeklyReserve,5);
});

test("scheduled Gemini and 3P separate, week 24h/6h, short countdown opt-in, stale excluded",()=>{
  const go=(t,p,extra={})=>run(t,p,80,{}, {provider:"antigravity",id:"ag:1",
    primaryWindows:[win("5h",72,by-19*hour),win("Wk",80,by)],
    extraWindows:[win("3P Wk",40,by),win("3P 5h",30,by-19*hour)],...extra});
  const a=go(by-24*hour);
  assert.equal(a.alerts.length,2);
  assert.equal(a.doc.upcoming_resets.length,4);
  assert.match(a.view.summary,/80%/);
  assert.equal(go(by-23*hour,a.doc).alerts.length,0);
  assert.equal(go(by-6*hour,a.doc).alerts.length,2);
  assert.equal(go(now,{reminders:{shortHours:[1],weeklyHours:[]}}).alerts.length,2);
  assert.equal(go(now,null,{status:"stale"}).doc.upcoming_resets.length,4);
  assert.equal(go(now,null,{status:"error"}).alerts.length,2);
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

test("public post source, independent backoff, empty is not cancellation",async()=>{
  let tries=0, backups=0;
  const reader=new ResetSources(null,{antigravity:async()=>{tries++;throw Error("HTTP 502")},codex:async()=>{backups++;return parsed}});
  const providers=new Set(["codex","antigravity"]);
  await reader.refresh(providers,now);
  await reader.refresh(providers,now+30);
  assert.deepEqual([tries,backups],[1,1]);
  assert.equal(reader.view(now).codex.item.latest_by,by);
  assert.equal(reader.view(now).antigravity.status,"讀不到");
  await reader.refresh(providers,now+1200);
  assert.deepEqual([tries,backups],[1,2]);
  assert.equal(reader.view(by).codex.item,null);
  reader.read.codex=async()=>null;
  await reader.refresh(providers,now+2400);
  assert.equal(reader.view(now+2400).codex.item?.confidence,"待確認");
  assert.equal(reader.view(by).codex.item,null);
});

// Reworded fixture for the two events in the Dec 27 post, times in Taipei.
const third = { ...raw, tweet_url:"https://x.com/thsottiaux/status/2136995950824673692",
  scheduled_for:"2026-12-28T00:00:00Z",
  text:"Delayed Plus refill is done now. Another one tomorrow. Lands by 4pm PST." };
const noon = sec("2026-12-27T12:23:05+08:00"), next = by + 24*hour;
const scheduled = scheduled_reset => fromBackup({scheduled_reset});
const providers = new Set(["codex"]);

for (const phrase of [
  "Next reset lands tomorrow", "Another reset arrives tomorrow", "A second refill tomorrow",
  "Reset lands tomorrow", "Second reset landing tomorrow", "Tomorrow", "More capacity tomorrow",
  "Back to full tomorrow", "Fresh limits tomorrow", "Round three tomorrow", "Try again tomorrow",
  "Yesterday was cancelled. Tomorrow", "Already refilled, more tomorrow",
]) test("refill and next notice coexist: "+phrase,async()=>{
  const feed=await replay()(noon-600,scheduled({...third,text:phrase+" by 4pm PST."}));
  const before=run(noon-600,null,45,feed);
  const after=run(noon,before.doc,100,feed);
  assert.equal(after.events[0].after,100);
  assert.equal(after.doc.upcoming_resets.find(r=>r.kind==="announced")?.latest_by,next);
  assert.match(after.view.summary,/已補滿.*\n.*預告.*12\/28 08:00/);
  assert.equal(after.doc.accounts[0].announcedBy,undefined);
  assert.equal(run(next,after.doc,100,feed).view.notices.length,0);
});

test("empty reads keep provenance across reload without extra dispatch, urgency or countdown alerts",async()=>{
  let result=scheduled(third);
  const feed=new ResetSources(null,{codex:async()=>result});
  await feed.refresh(providers,noon);
  result=scheduled(null);
  for(const t of [noon+1200,noon+2400]){
    await feed.refresh(providers,t);
    feed.cache=JSON.parse(JSON.stringify(feed.cache));
    const sources=feed.view(t);
    const q=run(t,null,90,sources,{primaryWindows:[win("5h",90,t+hour),win("Wk",90,t+200000)]});
    const r=q.doc.upcoming_resets.find(r=>r.kind==="announced");
    assert.equal(r?.source_url,third.tweet_url);
    assert.equal(r.checked,noon);
    assert.equal(r.confidence,"待確認");
    assert.match(q.view.notices[0].text,/待確認.*12\/28 08:00.*12\/27 12:23/);
    assert.equal(q.doc.accounts[0].weeklyReserve,5);
    assert.equal(q.doc.accounts[0].announcedBy,undefined);
    assert.equal(q.doc.recommendations.heavy[0].urgent,false);
    assert.equal(q.alerts.length,0);
    assert.doesNotMatch(q.view.summary,/可能作廢.*加派/);
    assert.equal(buildQuota([{provider:"codex",id:"codex:a",updatedAt:t,status:"ok",
      primaryWindows:[win("5h",90,t+hour),win("Wk",90,t+200000)]}],null,t,2,sources).doc.recommendations.heavy.length,0);
  }
  result=scheduled(third);
  await feed.refresh(providers,noon+3600);
  assert.equal(feed.view(noon+3600).codex.item.confidence,"最晚時間");
  assert.equal(feed.view(next).codex.item,null);
});

test("cold cache accepts only a dated follow-up from an allowed latest post, never resurrects a withdrawal",async()=>{
  const latest_reset={text:third.text,source:{url:third.tweet_url}};
  const fallback=()=>fromBackup({scheduled_reset:null,latest_reset});
  let result=fallback();
  const feed=new ResetSources(null,{codex:async()=>result});
  await feed.refresh(providers,noon);
  const r=feed.view(noon).codex.item;
  assert.equal(r?.latest_by,next);
  assert.equal(r.confidence,"待確認");
  result=scheduled({...third,status:"withdrawn"});
  await feed.refresh(providers,noon+1200);
  assert.equal(feed.view(noon+1200).codex.item,null);
  result=fallback();
  await feed.refresh(providers,noon+2400);
  assert.equal(feed.view(noon+2400).codex.item,null);
  for(const text of ["Reset done", "Another tomorrow", "Reset completed today by 4pm PST"])
    assert.equal(fromBackup({scheduled_reset:null,latest_reset:{...latest_reset,text}}),null);
  assert.throws(()=>fromBackup({scheduled_reset:null,latest_reset:{...latest_reset,source:{url:"https://example.org"}}}));
});

test("only a matching structured cancellation or completion closes a notice",async()=>{
  for(const status of ["cancelled","canceled","withdrawn","completed"]){
    const poll=replay();
    await poll(noon,scheduled(third));
    assert.ok((await poll(noon+1200,scheduled({status}))).codex.item);
    assert.ok((await poll(noon+2400,scheduled({...raw,status}))).codex.item);
    assert.equal((await poll(noon+3600,scheduled({...third,status}))).codex.item,null);
  }
});

test("undated Gemini posts keep a fixed 48h lifetime and explicit cancellation clears immediately",async()=>{
  const entry={url:"https://x.com/antigravity/status/2136233307503525904",quoteText:"New reset soon"};
  let result=fromGemini({upcomingReset:entry});
  const start=Math.ceil(result.posted), end=result.posted+172800;
  const feed=new ResetSources(null,{antigravity:async()=>result});
  const refresh=t=>feed.refresh(new Set(["antigravity"]),t);
  await refresh(start);
  result=fromGemini({upcomingReset:null});
  await refresh(start+1200);
  assert.equal(feed.view(end-1).antigravity.item.pending,true);
  assert.equal(feed.view(end).antigravity.item,null);
  result=fromGemini({upcomingReset:{...entry,status:"canceled"}});
  await refresh(start+2400);
  assert.equal(feed.view(start+2400).antigravity.item,null);
});

function replay() {
  const feed=new ResetSources(null,{});
  return async (at,item)=>{
    feed.read.codex=async()=>item;
    await feed.refresh(providers,at);
    feed.cache=JSON.parse(JSON.stringify(feed.cache));
    return feed.view(at);
  };
}
function extraChoices(t,sources) {
  return buildQuota([{provider:"codex",id:"codex:a",activeGpt:0,status:"ok",updatedAt:t,
    primaryWindows:[win("5h",90,t+hour),win("Wk",90,t+200000)]}],null,t,2,sources).doc.recommendations.heavy;
}
test("withdrawn schedule cannot be replayed to authorize extra work",async()=>{
  const poll=replay();
  assert.equal(extraChoices(noon,await poll(noon,scheduled(third)))[0].extra,true);
  assert.equal((await poll(noon+1200,scheduled({...third,status:"withdrawn"}))).codex.item,null);
  const stale=await poll(noon+2400,scheduled(third));
  assert.deepEqual(extraChoices(noon+2400,stale),[]);
  assert.equal(stale.codex.item,null);
});

for (const status of ["withdrawn","completed","canceled","cancelled"]) {
  for (const badSchedule of [true,false]) test(status+" survives malformed "+(badSchedule?"schedule":"history")+" and replay",async()=>{
    let data={scheduled_reset:third};
    const feed=new ResetSources(null,{codex:async()=>fromBackup(data)});
    await feed.refresh(providers,noon);
    assert.equal(extraChoices(noon,feed.view(noon))[0].extra,true);
    data=badSchedule
      ? {scheduled_reset:{...third,tweet_url:undefined},latest_reset:{status,source:{url:third.tweet_url}}}
      : {scheduled_reset:{status,tweet_url:third.tweet_url},latest_reset:{status,source:{url:"https://x.com/thsottiaux/status/"}}};
    await feed.refresh(providers,noon+1200);
    const closed=feed.view(noon+1200);
    feed.cache=JSON.parse(JSON.stringify(feed.cache));
    data={scheduled_reset:third};
    await feed.refresh(providers,noon+3600);
    const replayed=feed.view(noon+3600);
    assert.deepEqual(extraChoices(noon+3600,replayed),[]);
    assert.equal(closed.codex.item,null);
    assert.equal(replayed.codex.item,null);
  });
}
test("withdrawn latest post retires the matching schedule",async()=>{
  const poll=replay();
  await poll(noon,scheduled(third));
  const result=fromBackup({scheduled_reset:null,latest_reset:{
    source:{url:third.tweet_url},text:third.text,status:"withdrawn"}});
  assert.equal((await poll(noon+1200,result)).codex.item,null);
});
test("old cache keyed only by URL survives empty reads and closes by post ID",async()=>{
  const feed=new ResetSources(null,{codex:async()=>null});
  feed.cache.codex={checked:noon,item:{source_url:third.tweet_url,posted:noon-3600,latest_by:next}};
  await feed.refresh(providers,noon+1200);
  assert.equal(feed.view(noon+1200).codex.items.length,1);
  feed.read.codex=async()=>scheduled({...third,status:"completed"});
  await feed.refresh(providers,noon+2400);
  assert.deepEqual(feed.view(noon+2400).codex.items,[]);
});
test("withdrawal beats a simultaneous stale schedule for the same post",async()=>{
  const item=fromBackup({scheduled_reset:third,latest_reset:{tweet_url:third.tweet_url,status:"withdrawn"}});
  assert.equal((await replay()(noon,item)).codex.item,null);
});
test("broken supplied date cannot authorize extra work",async()=>{
  const sources=await replay()(noon,scheduled({...third,scheduled_for:"broken"}));
  assert.deepEqual(extraChoices(noon,sources),[]);
  assert.equal(sources.codex.status,"待確認");
});
const postUrl=t=>"https://x.com/thsottiaux/status/"+((BigInt(t*1000)-1288834974657n)<<22n);
test("a post dated 30 years ahead cannot survive a year of polling",async()=>{
  const poll=replay(), year=365*86400;
  const item=scheduled({...third,tweet_url:postUrl(noon+30*year),text:"Reset soon"});
  await poll(noon,item);
  assert.equal((await poll(noon+year,item)).codex.item,null);
});

test("completion, stale repost and old withdrawal cannot replace a different live notice",async()=>{
  const poll=replay();
  const a={...third,tweet_url:postUrl(noon-7200)};
  const b={...third,tweet_url:postUrl(noon-3600)};
  await poll(noon,scheduled(a));
  await poll(noon+1200,scheduled({...a,status:"completed"}));
  assert.equal((await poll(noon+2400,scheduled(a))).codex.item,null);
  await poll(noon+3600,scheduled(b));
  const old=fromBackup({scheduled_reset:null,latest_reset:{tweet_url:a.tweet_url,status:"cancelled"}});
  assert.equal((await poll(noon+4800,old)).codex.item.source_url,b.tweet_url);
  assert.equal((await poll(noon+6000,scheduled(a))).codex.item.source_url,b.tweet_url);
});
test("valid reschedule retires its previous time even across cache reload",async()=>{
  const poll=replay();
  await poll(noon,scheduled(third));
  const later={...third,scheduled_for:"2026-12-28T00:45:00Z",text:"Reset lands tomorrow by 4:45pm PST."};
  assert.equal((await poll(noon+1200,scheduled(later))).codex.item.latest_by,next+2700);
  const replayed=await poll(noon+2400,scheduled(third));
  assert.equal(replayed.codex.item.latest_by,next+2700);
  assert.deepEqual(extraChoices(noon+2400,replayed),[]);
});
test("unverified time cannot renew confirmation or affect dispatch",async()=>{
  for (const scheduled_for of [null,undefined,"2026-12-28T00:00:00","2026-12-27T24:00:00Z","2026-12-28T00:00:00.001Z"]){
    const poll=replay();
    await poll(noon,scheduled(third));
    const sources=await poll(noon+1200,scheduled({...third,scheduled_for}));
    assert.equal(sources.codex.checked,noon);
    assert.equal(sources.codex.item.confidence,"待確認");
    assert.deepEqual(extraChoices(noon+1200,sources),[]);
  }
});
test("even repeated future-dated undated polls expire 48h after first sighting",async()=>{
  const poll=replay(), item=scheduled({...third,tweet_url:postUrl(noon+hour),text:"Reset soon"});
  assert.equal((await poll(noon,item)).codex.status,"待確認");
  assert.equal((await poll(noon+47*hour,item)).codex.item.firstSeen,noon);
  assert.equal((await poll(noon+48*hour,item)).codex.item,null);
});
test("overlapping posts and a manual date stay visible until their individual deadlines",async()=>{
  const poll=replay(), other={...third,tweet_url:postUrl(noon-60)};
  await poll(noon,scheduled(third));
  const both=await poll(noon+1200,scheduled(other));
  const manual={knownNextReset:{codex:new Date((next+hour)*1000).toISOString()}};
  const q=run(noon+1200,manual,90,both);
  assert.deepEqual(new Set(q.view.notices.map(n=>n.url)),new Set([null,third.tweet_url,other.tweet_url]));
  assert.equal(buildQuota([],null,noon+1200,0,both).view.notices.length,2);
  const remaining=await poll(noon+2400,fromBackup({scheduled_reset:other,
    latest_reset:{tweet_url:third.tweet_url,status:"completed"}}));
  assert.deepEqual(run(noon+2400,null,90,remaining).view.notices.map(n=>n.url),[other.tweet_url]);
});
test("retained forecast cannot increase dispatch after refill or ignore current balances",()=>{
  const feed=source(scheduled(third));
  const sample=(t,p,n,count)=>buildQuota([{id:"codex:a",provider:"codex",updatedAt:t,status:"ok",activeGpt:0,
    primaryWindows:[win("5h",90,t+hour),win("Wk",n,t+200000)]}],p,t,count,feed).doc;
  const full=sample(noon,sample(noon-600,null,45,0),100,0);
  assert.equal(sample(noon+7200,full,88,2).recommendations.heavy.length,0);
  assert.equal(sample(noon+7200,full,88,0).recommendations.heavy[0].urgent,false);
  assert.equal(sample(noon+7200,full,8,0).recommendations.heavy.length,0);
});

const iso=t=>new Date(t*1000).toISOString();
test("manual forecasts expire at the earlier of their deadline and 48 hours, even after reload",()=>{
  let previous={knownNextReset:{codex:iso(noon+365*86400),claude:iso(noon+hour)}};
  for (const [elapsed,count] of [[0,2],[hour,1],[48*hour-1,1],[48*hour,0],[49*hour,0]]) {
    const q=buildQuota([],previous,noon+elapsed,null,{});
    assert.equal(q.view.notices.length,count);
    assert.equal(Object.keys(q.doc.knownNextReset).length,count);
    previous=JSON.parse(JSON.stringify(q.doc));
  }
});

test("manual edits start a new lifetime only for the changed provider",()=>{
  const far=iso(noon+90*hour);
  const first=buildQuota([],{knownNextReset:{codex:far,claude:far}},noon,null,{}).doc;
  first.knownNextReset.codex=iso(noon+91*hour);
  const edited=buildQuota([],first,noon+24*hour,null,{}).doc;
  assert.deepEqual(buildQuota([],edited,noon+48*hour,null,{}).doc.knownNextReset,{codex:iso(noon+91*hour)});
  assert.deepEqual(buildQuota([],edited,noon+72*hour,null,{}).doc.knownNextReset,{});
});

// Exercise the server functions with a private quota file, without starting the server.
const pause="工作負載讀不到，暫停派工";
test("unknown workload keeps the refill event, forecast and reminder together",()=>{
  const feed=source(scheduled(third));
  const row=(time,n)=>({id:"codex:a",provider:"codex",name:"A",status:"ok",updatedAt:time,
    primaryWindows:[win("5h",95,noon+hour),win("Wk",n,noon+3*86400)]});
  const prior=buildQuota([row(noon-600,45)],null,noon-600,0,{}).doc;
  const result=buildQuota([row(noon,100)],prior,noon,null,feed);
  assert.equal(result.events[0].after,100);
  assert.match(result.view.summary,/工作負載讀不到，暫停派工\n已補滿.*預告.*12\/28 08:00/);
  assert.equal(result.view.notices[0].url,third.tweet_url);
  assert.doesNotMatch(JSON.stringify(result.alerts),/可派|加派|換帳號/);
});

function quotaFixture(t,knownNextReset={}) {
  const dir=mkdtempSync(join(tmpdir(),"deskcat-load-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,"quota.json");
  const read=()=>JSON.parse(readFileSync(path,"utf8"));
  const save=doc=>writeFileSync(path,JSON.stringify(doc));
  save({knownNextReset});
  const src=readFileSync(new URL("./index.mjs",import.meta.url),"utf8");
  const slice=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)));
  const functions=slice("function rankableAccounts(","function computeOverallScore(")+
    slice("async function updateSmartQuota(","function evaluateNotifications(");
  function start() {
    const state={settings:{picksPinActive:true},activeAccountId:"ag:a",credStamps:new Map(),agyProfileSignedIn:{}};
    let room,write;
    const deps={state,resetSources:{view:()=>({})},buildQuota,CONFIG_DIR:dir,join,readFileSync,logLine(){},
      agyRefresher:{lastAttemptAt:new Map()},isHidden:()=>false,displayName:(_,a)=>a.name,inQuietHours:()=>false,
      prepareRankableAccounts,selectHudPicks,selectRankedPicks,toSmartPick:(_,e)=>e.acc.id,
      boundedWorkloadRead:operation=>boundedWorkloadRead(operation,80),
      getWarRoom:async()=>{if(room instanceof Error) throw room; return room;},gptCount,
      publishQuota:(path,input,now,count,sources,allow)=>publishQuota(path,input,now,count,sources,allow,write)};
    const [update,panel,hud]=Function(...Object.keys(deps),functions+
      ";return [updateSmartQuota,computePicks,computeHudPicks];")(...Object.values(deps));
    return async (time,mode="ok",remaining=90)=>{
      room={present:true,schema_version:2,running_complete:true,running:[],generated_at:iso(time)};
      if(typeof mode==="function") room=mode(time);
      if(mode==="null") room=null;
      if(mode==="throw") room=Error("offline");
      if(mode==="stale") room.generated_at=iso(time-901);
      if(mode==="incomplete") room.running_complete=false;
      write=mode==="disk"?()=>{throw Object.assign(Error("full"),{code:"ENOSPC"});}:undefined;
      const rows=["antigravity","codex","claude"].map((provider,i)=>({
        id:["ag:a","codex:b","claude:c"][i],name:provider,provider,status:"ok",updatedAt:time,effectiveRemaining:remaining,
        primaryWindows:[win("5h",remaining,time+hour),win("Wk",remaining,time+10*hour)]}));
      const {alerts}=await update(rows,new Map([["codex:b",{t3InstanceId:"codex:b"}]]),time,true);
      return {state,alerts,doc:read(),panel:panel(rows,state.settings,{},time),hud:hud(rows,state.settings,{},time)};
    };
  }
  return {start,read,save};
}

test("a workload provider that never responds cannot hold quota publication open",async t=>{
  const update=quotaFixture(t,{claude:iso(noon+hour)}).start();
  assert.ok((await update(noon)).hud.length);
  const paused=await update(noon+60,()=>new Promise(()=>{}),79);
  assert.deepEqual([paused.panel,paused.hud,paused.doc.recommendations.heavy],[[],[],[]]);
  assert.equal(paused.doc.generatedAt,noon+60);
  assert.equal(paused.doc.accounts[0].windows[0].remainingPercent,79);
  assert.equal(paused.state.upcoming.notices.length,1);
  const good=await update(noon+120,"ok",76);
  assert.ok(good.panel.length && good.hud.length && good.doc.recommendations.heavy.length);
  assert.equal(good.doc.accounts[0].windows[0].remainingPercent,76);
});

test("raw workload corruption and hung calls publish paused, fresh quotas until a valid poll",async t=>{
  const {start,read}=quotaFixture(t,{codex:iso(noon+hour)});
  const update=start();
  const row={kind:"running",project_id:"demo",project_name:"Demo",thread_id:"b",title:"test",is_mainline:false,
    status_tag:"",reason:"執行中",provider_instance_id:"codex:b",model:"gpt-6",updated_at:iso(noon),open_url:null};
  const raw=running_threads=>time=>new WarRoomReader({readFile:()=>JSON.stringify({
    schema_version:2,generated_at:iso(time),attention_queue:[],running_threads})}).read();
  assert.equal((await update(noon,raw([]),85)).panel.length,3);
  let release;
  const late=new Promise(resolve=>{release=resolve;});
  let time=noon;
  for (const mode of [raw([null]),raw([{},"bad"]),raw([{model:"gpt-6",provider_instance_id:"codex:b"},null]),
    raw([row,null]),()=>late]) {
    time+=60;
    const {doc,state,panel,hud}=await update(time,mode,81);
    assert.equal(doc.runningGpt,null);
    assert.equal(doc.generatedAt,time);
    assert.equal(doc.accounts[0].windows[0].remainingPercent,81);
    assert.equal(state.upcoming.notices.length,1);
    assert.equal(state.quotaHint,pause);
    assert.deepEqual([panel,hud,doc.recommendations.heavy],[[],[],[]]);
  }
  const good=await update(time+60,raw([row,{...row,thread_id:"c",model:"claude",provider_instance_id:"claude:c"}]),76);
  assert.equal(good.doc.runningGpt,1);
  assert.equal(good.doc.accounts.find(a=>a.provider==="codex").activeGpt,1);
  assert.equal(good.doc.accounts[0].windows[0].remainingPercent,76);
  assert.deepEqual([good.panel.length,good.hud.length,good.doc.recommendations.heavy.length],[3,2,3]);
  release(await raw([])(time));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(read(),good.doc);
  assert.equal(good.state.dispatchPause,"");
});

for (const mode of ["null","throw","stale","incomplete"]) test("unknown workload pauses every outlet, then recovers: "+mode,async t=>{
  const {start,read,save}=quotaFixture(t,{codex:iso(noon+hour)});
  const update=start();
  const before=await update(noon);
  assert.ok(before.doc.recommendations.heavy.length && before.panel.length && before.hud.length);
  const edit=read();
  edit.knownNextReset.claude=iso(noon+2*hour);
  save(edit);
  const {state,alerts,doc,panel,hud}=await update(noon+60,mode);
  assert.equal(state.upcoming.notices.length,2);
  assert.equal(doc.generatedAt,noon+60);
  assert.equal(doc.runningGpt,null);
  assert.equal(state.quotaHint,pause);
  assert.ok(state.upcoming.summary.includes(pause));
  assert.deepEqual(panel,[]);
  assert.deepEqual(hud,[]);
  const {small,normal,heavy,reviewByAuthor}=doc.recommendations;
  for (const picks of [small,normal,heavy,...Object.values(reviewByAuthor)]) assert.deepEqual(picks,[]);
  assert.ok(alerts.some(([,body])=>body.includes(pause)));
  assert.doesNotMatch(JSON.stringify([alerts,doc.upcoming_resets]),/可派|加派|換帳號/);
  const resumed=await update(noon+120);
  assert.ok(resumed.doc.recommendations.heavy.length && resumed.panel.length && resumed.hud.length);
  assert.match(resumed.state.quotaHint,/重活先給/);
});

test("first workload failure persists manual deadlines through reload and recovery",async t=>{
  const {start,read}=quotaFixture(t,{codex:iso(noon+hour),claude:iso(noon+72*hour)});
  const update=start();
  assert.equal((await update(noon,"throw")).state.upcoming.notices.length,2);
  assert.equal(read().manualResetSeen.claude.firstSeen,noon);
  assert.equal((await update(noon+hour,"throw")).state.upcoming.notices.length,1);
  assert.equal((await start()(noon+48*hour-1,"throw")).state.upcoming.notices.length,1);
  assert.equal((await start()(noon+48*hour,"throw")).state.upcoming.notices.length,0);
  const reload=start();
  assert.equal((await reload(noon+49*hour,"throw")).state.upcoming.notices.length,0);
  assert.equal((await reload(noon+50*hour)).state.upcoming.notices.length,0);
});

test("quota write failure shows an error, keeps notices and suspends picks until recovery",async t=>{
  const {start}=quotaFixture(t,{codex:iso(noon+hour)});
  const update=start();
  const before=await update(noon);
  const failed=await update(noon+60,"disk");
  assert.match(failed.state.quotaHint,/更新失敗/);
  assert.match(failed.state.upcoming.summary,/更新失敗/);
  assert.equal(failed.state.upcoming.notices.length,1);
  assert.deepEqual(failed.doc,before.doc);
  assert.deepEqual(failed.panel,[]);
  assert.deepEqual(failed.hud,[]);
  assert.ok((await update(noon+120)).hud.length);
});
