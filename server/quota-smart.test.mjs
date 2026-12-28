import test from "node:test";
import assert from "node:assert/strict";
import { buildQuota, gptCount, POLICY } from "./quota-smart.mjs";
import { AgyActivityRefresher } from "./agy-activity-refresh.mjs";
import { buildView } from "./warroom.mjs";

const at = s => Date.parse("2026-12-" + s + "+08:00") / 1000;
const now = at("26T06:49:00"), end = now + 3 * 86400;
const win = (label, remainingPercent, resetAt = end) => ({ label, remainingPercent, resetAt });
function acc(updatedAt, rem, opts = {}) {
  return { id: "ag:a", provider: "antigravity", name: "private", displayName: "A", identity: "one",
    updatedAt, status: "ok", primaryWindows: [win("5h", 85, updatedAt+3600), win("Wk", rem)], ...opts };
}
const snapshot = (rows, prev, t = now, count = 0) => buildQuota(rows, prev, t, count);
const first = snapshot([acc(now-900, 30)], null, now-900).doc;
const restart = doc => JSON.parse(JSON.stringify(doc));

test("six well funded GPT accounts: ordinary cap and one-hour pause on urgent extras", () => {
  const six = (t,n) => Array.from({length:6}, (_,i) =>
    acc(t,n,{provider:"codex",id:"codex:"+i,activeGpt:i<2?1:0}));
  const forecast={codex:{status:"ok",item:{posted:now+1,latest_by:now+7200,source_level:"backup"}}};
  const count = (t,prev,running=2) => buildQuota(six(t,100),prev,t,running,forecast).doc.recommendations.heavy.length;
  assert.equal(snapshot(six(now,100),null,now,1).doc.recommendations.heavy.length,6);
  assert.equal(snapshot(six(now,100),null,now,2).doc.recommendations.heavy.length,0);
  assert.equal(count(now+1,null),6);
  const prior=snapshot(six(now-600,60),null,now-600,2).doc;
  const fresh=snapshot(six(now,100),prior,now,2).doc;
  assert.equal(fresh.recommendations.heavy.length,0);
  assert.equal(count(now+3599,fresh),0);
  assert.equal(count(now+3600,fresh),6);
  assert.equal(count(now+1,null,null),0);
});

test("12/25 06:51 unchanged deadline, 10 points to full, bounded interval and durable dedup", () => {
  const t = at("25T06:51:00");
  for (const provider of ["claude", "antigravity"]) {
    const before = snapshot([acc(t-900, 90, {provider})], null, t-900);
    assert.equal(before.events.length, 0);
    const after = snapshot([acc(t, 100, {provider})], restart(before.doc), t+18);
    assert.equal(after.events.length, 1);
    assert.deepEqual(after.events[0], { accountId:"ag:a", id:"ag:a", label:"Wk", before:90, after:100,
      oldResetAt:end, resetAt:end, from:t-900, to:t, detectedAt:t+18 });
    const repeated = snapshot([acc(t, 100, {provider})], restart(after.doc), t+28);
    assert.equal(repeated.events.length, 0);
    const later = snapshot([acc(t+900, 100, {provider})], restart(repeated.doc), t+900);
    assert.equal(later.events.length, 0);
    assert.equal(later.doc.accounts[0].recentResets.length, 1);
  }
});

test("12/26 06:49 new deadline, separate third party and Gemini buckets", () => {
  const input = (t,r,u,d) => acc(t,r,{primaryWindows:[win("Wk",r,d)],extraWindows:[win("3P Wk",u)]});
  const old = snapshot([input(now-900, 20, 18, end)], null, now-900);
  const fresh = snapshot([input(now, 100, 19, end+86400)], old.doc);
  assert.deepEqual(fresh.events.map(e => e.label), ["Wk"]);
  const next = snapshot([input(now+900, 99, 100, end+86400)], fresh.doc, now+900);
  assert.deepEqual(next.events.map(e => e.label), ["3P Wk"]);
  assert.match(next.hint,/3P Wk/);
  assert.equal(snapshot([input(now, 20, 18, end-3600)], old.doc).events.length,1);
});

test("15 points inclusive, near-full threshold 5 points, no small jitter", () => {
  for (const [before,after,expected] of [[30,45,1],[30,44,0],[94,99,1],[96,100,0],[91,98,0],[99,100,0],[100,98,0]]) {
    const old = snapshot([acc(now-900,before)],null,now-900);
    assert.equal(snapshot([acc(now,after)],old.doc).events.length,expected);
  }
});

test("logout, relogin, account change, failure, stale and expired samples break continuity", () => {
  for (const rows of [[], ...["error","cooldown","stale","idle","expired"].map(status => [acc(now,100,{status})]),
    [acc(now,100,{name:"other"})],[acc(now,100,{identity:"new session"})],
    [acc(now,100,{id:"ag:b"})],[acc(now-1500,100)],[acc(now+60,100)]]) {
    const mid = snapshot(rows,first);
    assert.equal(mid.events.length,0);
    assert.equal(snapshot([acc(now+300,100)], mid.doc, now+300).events.length,0);
  }
  const old = snapshot([acc(now-900,5,{primaryWindows:[win("Wk",5,now)]})],null,now-900);
  assert.equal(snapshot([acc(now,100)],old.doc).events.length,0);
  assert.equal(snapshot([acc(now+901,100)],first,now+901).events.length,0);
});

test("out-of-order or repeated cache cannot lower baseline and fabricate a jump", () => {
  for (const t of [now-901,now-900]) {
    const older = snapshot([acc(t,1)],first);
    assert.equal(older.doc.accounts[0].readAt,now-900);
    assert.equal(snapshot([acc(now,30)],older.doc).events.length,0);
  }
});

test("sliding windows and delayed Codex start are not resets", () => {
  const shifted = acc(now,30,{primaryWindows:[win("5h",100,now+3600),win("Wk",30,end+2)]});
  assert.equal(snapshot([shifted],first).events.length,0);
  const codex = { provider:"codex",id:"codex:a" };
  const old = snapshot([acc(now-900,30,codex)],null,now-900);
  const later = acc(now,30,{...codex,primaryWindows:[win("Wk",30,end+86400)]});
  assert.equal(snapshot([later],old.doc).events.length,0);
  later.primaryWindows[0].remainingPercent=100;
  assert.equal(snapshot([later],old.doc).events.length,1);
});

test("manual known deadline survives round trip, reservations, model limits and cross-vendor review", () => {
  const t = at("26T11:00:00");
  const rows = [acc(t,90), acc(t,40,{provider:"codex",id:"codex:b"}), acc(t,34,{provider:"claude",id:"claude:c"})];
  const doc = snapshot(rows,{knownNextReset:{codex:"2026-12-27T08:00:00+08:00"}},t).doc;
  const r = doc.recommendations;
  assert.equal(r.heavy[0].model,"gpt-6.3-astra high");
  assert.equal(r.heavy[1].model,"gemini-4-neon xhigh");
  assert.equal(r.small[0].model,"gemini-helium low");
  assert.equal(r.normal[0].model,"gemini-4-neon high");
  assert.equal(r.reviewByAuthor.antigravity[0].accountId,"codex:b");
  assert.equal(r.reviewByAuthor.codex[0].accountId,"ag:a");
  assert.equal(doc.accounts[2].weeklyReserve,10);
  assert.equal(snapshot([acc(at("30T00:00:00"),35,{provider:"claude"})],null,at("30T00:00:00")).doc.accounts[0].weeklyReserve,5);
  for (const count of [2,3]) assert.deepEqual(snapshot(rows,doc,t,count).doc.recommendations.heavy.map(x=>x.accountId),["ag:a","claude:c"]);
  for (const count of [null,-1,NaN,0.5]) {
    const {doc:paused,hint}=snapshot(rows,doc,t,count);
    const {small,normal,heavy,reviewByAuthor}=paused.recommendations;
    for (const picks of [small,normal,heavy,...Object.values(reviewByAuthor)]) assert.deepEqual(picks,[]);
    assert.equal(hint,"工作負載讀不到，暫停派工");
  }
  doc.knownNextReset = {antigravity:"2026-12-27T06:00:00+08:00"};
  const edited = snapshot(rows,restart(doc),t).doc;
  assert.equal(edited.recommendations.heavy[0].accountId,"ag:a");
  assert.equal(edited.knownNextReset.codex,undefined);
  assert.doesNotMatch(JSON.stringify(edited),/private|one"|displayName|identity":"one/);
});

test("rotation after refill, weekly deadline, missing and independent window budgets", () => {
  const pair = (t,n) => [acc(t,n),acc(t,n,{id:"ag:b"})];
  const fresh = snapshot(pair(now,100),snapshot(pair(now-900,30),null,now-900).doc);
  const next = snapshot(pair(now+900,100),fresh.doc,now+900);
  assert.notEqual(fresh.doc.recommendations.heavy[0].accountId,next.doc.recommendations.heavy[0].accountId);
  for (const [h,w,ok] of [[20,10,true],[19,90,false],[80,9,false],[100,null,false]]) {
    const row = acc(now,w,{primaryWindows:[win("5h",h),win("Wk",w,now+600)]});
    const doc = snapshot([acc(now,100,{id:"ag:b"}),row],null).doc;
    assert.equal(doc.recommendations.heavy[0].accountId,ok?"ag:a":"ag:b");
    if (w===null) assert.equal(doc.accounts[1].status,"不明");
  }
});

test("count only from current War Room, missing count fails closed", () => {
  const running=(thread_id,model,provider_instance_id)=>({kind:"running",project_id:"demo",project_name:"Demo",
    thread_id,title:"Test",is_mainline:false,status_tag:"",reason:"執行中",model,provider_instance_id,
    updated_at:"",open_url:null});
  const raw = {schema_version:2, generated_at:new Date(now*1000).toISOString(), attention_queue:[],
    running_threads:[running("1","gpt-6.3-astra",""),running("2","","codex"),running("3","gemini","ag")]};
  const room = buildView(raw);
  assert.equal(gptCount(buildView({...raw,running_threads:null}),now),null);
  assert.equal(gptCount(room,now),2);
  assert.equal(gptCount(room,now+901),null);
  assert.equal(gptCount({...room,stale:true},now),null);
});

test("linked idle profile rechecks after 15 min, respects disable, cooldown and fresh cache", async () => {
  let t=now;
  const ref = new AgyActivityRefresher({idlePollSecs:POLICY.poll,now:()=>t});
  const rows = () => [{acc:{id:"ag:a"},activityTs:0,lastObservedAt:now-899}];
  const probe = async () => ({ok:true});
  assert.equal((await ref.runBatch(rows,probe)).updated.length,0);
  t++;
  assert.equal((await ref.runBatch(rows,probe,{intervalSecs:0})).updated.length,0);
  assert.equal((await ref.runBatch(rows,probe)).updated.length,1);
  assert.equal((await ref.runBatch(rows,probe)).updated.length,0);
  t+=900;
  assert.equal(ref.shouldRefreshAccount({accountId:"ag:a",t3CacheUpdatedAt:t-1}).due,false);
  ref.backoffUntil.set("ag:a",t+100);
  assert.equal((await ref.runBatch(rows,probe)).updated.length,0);
  t+=100;
  const failure = async () => ({ok:false,status:"error"});
  for (let i=0;i<2;i++) {
    await ref.runBatch(rows,failure);
    t+=900;
  }
  assert.equal(ref.shouldRefreshAccount({accountId:"ag:a"}).why,"failed_settled");
});

test("5h refill with a fixed boundary and a much later weekly boundary are both observed", () => {
  const a = acc(now,30,{primaryWindows:[win("5h",100,now+2700),win("Wk",30,end+86400)]});
  assert.deepEqual(snapshot([a],first).events.map(e=>e.label),["5h","Wk"]);
});
