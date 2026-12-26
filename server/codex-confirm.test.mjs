import test from "node:test";
import assert from "node:assert/strict";
import { QuotaCache } from "./quota-cache.mjs";
import * as providers from "./providers.mjs";
import { buildQuota } from "./quota-smart.mjs";

const id="codex:a", now=1798270420;
const cache=()=>new QuotaCache({path:"",write(){}});
const sample=(at,remaining=0,dispatchBlock=null)=>({
  id,provider:"codex",name:"A",status:"ok",updatedAt:at,dispatchBlock,
  effectiveRemaining:Math.min(remaining,84),primaryWindows:[
    {label:"5h",remainingPercent:remaining,resetAt:remaining?now+18000:now},
    {label:"Wk",remainingPercent:84,resetAt:now+90000}],
});
const view=a=>buildQuota([a],null,now+10,0);
const reason="工作區點數用完";
function waiting(a){
  const q=view(a);
  assert.equal(a.primaryWindows[0].remainingPercent,0);
  assert.equal(q.doc.accounts[0].status,"等確認");
  assert.match(q.view.blocked[0],/等確認/);
  assert.equal(q.doc.recommendations.heavy.length,0);
  assert.equal(q.doc.recommendations.reviewByAuthor.claude.length,0);
}

test("cached zero never rolls over; first post-reset probe bypasses interval, not backoff",()=>{
  const c=cache(),a=sample(now-5);
  c.reconcile(a,null,now-5);
  waiting(c.skipped(id,a,now+1));
  assert(c.mayFetch(id,now+1,600,false));
  c.noteAttempt(id,now+1);
  assert(!c.mayFetch(id,now+2,600,false));
  c.backoff[id]={next_allowed_at:now+60,is_rate_limit:true};
  assert(!c.mayFetch(id,now+5,0,true));
});
test("local exhausted record preserves original reset boundary",()=>{
  const w=providers.parseCodexWindow({used_percent:100,resets_at:now},"5h",now+1,true);
  assert.equal(w.remainingPercent,0);
  assert.equal(w.resetAt,now);
});
test("newer local record, network failure and incomplete API cannot clear credit hold",()=>{
  const c=cache();
  c.reconcile(sample(now-300,0,reason),null,now-300);
  const local=c.reconcile(sample(now-120,100),null,now+1);
  assert.equal(local.dispatchBlock,reason);
  waiting(local);
  const failed=c.reconcile({...sample(now+2),status:"error",primaryWindows:[]},null,now+2);
  assert.equal(failed.dispatchBlock,reason);
  waiting(failed);
  waiting(c.reconcile(sample(now+3,100),null,now+3,false));
  waiting(c.reconcile(sample(now-300,100),null,now+4,true));
  waiting(c.reconcile(sample(now+60,100),null,now+4,true));
  const ready=c.reconcile(sample(now+5,100),null,now+5,true);
  assert.equal(view(ready).doc.recommendations.heavy.length,1);
});
test("benign reason values do not override real flags",()=>{
  for(const value of ["none","ok",""," OK "]) {
    assert.equal(providers.codexBlock({rateLimitReachedType:value}),null);
    assert.equal(providers.codexBlock({rate_limit_reached_type:value,limit_reached:true}),"用量已達上限");
  }
});

test("API must explicitly allow both windows and not report another blocker",()=>{
  const window={used_percent:10};
  const rate_limit={allowed:true,limit_reached:false,primary_window:window,secondary_window:window};
  assert.equal(providers.codexApiAllowed({rate_limit}),true);
  for(const change of [{allowed:undefined},{limit_reached:true},{limit_reached:undefined},
    {primary_window:null},{primary_window:{used_percent:100}},{secondary_window:{used_percent:null}}])
    assert.equal(providers.codexApiAllowed({rate_limit:{...rate_limit,...change}}),false);
  assert.equal(providers.codexApiAllowed({rate_limit,rateLimitReachedType:"workspace_owner_credits_depleted"}),false);
});

test("restart keeps a denial pending until a newer official decision",()=>{
  const first=cache();
  first.reconcile(sample(now-90,0,reason),null,now-90,false);
  const c=cache();
  c.last_good=JSON.parse(JSON.stringify(first.last_good));
  waiting(c.skipped(id,sample(now),now-30));
  waiting(c.skipped(id,sample(now),now+1));
  assert.equal(view(c.reconcile(sample(now+2,0),null,now+2,false)).doc.accounts[0].status,"目前不能派");
  const partial=sample(now+3,80);
  partial.primaryWindows.pop();
  waiting(c.reconcile(partial,null,now+3,true));
  assert.equal(c.reconcile(sample(now+4,80),null,now+4,true).dispatchBlock,null);
  assert.equal(view(c.skipped(id,sample(now),now+5)).doc.accounts[0].status,"可用");
});

test("offline contract preserves credit reason even with no cached windows returned",()=>{
  const denied=sample(now-120,25,reason);
  const prev=buildQuota([denied],null,now-120,0).doc;
  const offline={...denied,status:"error",dispatchBlock:null,primaryWindows:[],updatedAt:now};
  const q=buildQuota([offline],prev,now,0);
  assert.equal(q.doc.accounts[0].blockReason,reason);
  assert.equal(q.doc.accounts[0].status,"等確認");
  assert.match(q.view.blocked[0],/工作區點數用完/);
  assert.equal(q.doc.recommendations.heavy.length,0);
});

test("early weekly refill restores dispatch and emits exactly one #29 event",()=>{
  const c=cache();
  const before=sample(now-600,100);
  before.primaryWindows[1]={label:"Wk",remainingPercent:0,resetAt:now+5*86400};
  const prev=buildQuota([c.reconcile(before,null,now-600,false)],null,now-600,0);
  const after=sample(now,100);
  after.primaryWindows[1]={...before.primaryWindows[1],remainingPercent:100};
  const restored=c.reconcile(after,null,now,true);
  const q=buildQuota([restored],prev.doc,now,0);
  assert.equal(q.doc.accounts[0].status,"可用");
  assert.equal(q.doc.recommendations.heavy[0].accountId,id);
  assert.deepEqual(q.events.map(e=>e.label),["Wk"]);
  assert.equal(buildQuota([restored],q.doc,now+1,0).events.length,0);
});

test("credit top-up before 5h deadline unlocks immediately, newer denial wins",()=>{
  const c=cache();
  c.reconcile(sample(now-1800,25,reason),null,now-1800,false);
  assert.equal(view(c.reconcile(sample(now,25),null,now,true)).doc.recommendations.heavy.length,1);
  const denied=c.reconcile(sample(now+1,25,reason),null,now+1,false);
  assert.equal(view(denied).doc.accounts[0].status,"目前不能派");
  assert.equal(c.reconcile(sample(now+2,25,"支出已達上限"),null,now+2,false).dispatchBlock,"支出已達上限");
});

test("offline across reset: no automatic refill, same status on headline, alert and contract",()=>{
  const c=cache();
  c.reconcile(sample(now-90,0,reason),null,now-90,false);
  const offline=c.reconcile({...sample(now+1),status:"error",primaryWindows:[]},null,now+1);
  waiting(offline);
  const q=buildQuota([offline],{knownNextReset:{codex:new Date((now+3600)*1000).toISOString()}},now+1,0);
  assert.match(q.view.summary,/等確認/);
  assert.match(q.alerts[0][1],/等確認/);
  assert.equal(q.doc.upcoming_resets[0].action,"等確認");
});

test("positive local readings and restored cache never authorize work",()=>{
  const c=cache();
  const local=c.reconcile(sample(now-30,85),null,now-30);
  assert.equal(view(local).doc.accounts[0].status,"等確認");
  assert.equal(view(local).doc.recommendations.heavy.length,0);
  const ok=c.reconcile(sample(now,85),null,now,true);
  assert.equal(view(ok).doc.accounts[0].status,"可用");
  const restarted=cache();
  restarted.last_good=structuredClone(c.last_good);
  assert.equal(view(restarted.skipped(id,ok,now+1)).doc.accounts[0].status,"等確認");
  const offline=c.reconcile({...ok,status:"error",primaryWindows:[]},null,now+2);
  assert.equal(view(offline).doc.accounts[0].status,"等確認");
  assert.equal(view(offline).doc.recommendations.heavy.length,0);
});

test("without any future window the fallback headline still reports the official status",()=>{
  const c=cache(), a=sample(now-60,0,reason);
  a.primaryWindows[1].remainingPercent=0;
  const denied=c.reconcile(a,null,now-60,false);
  const q=buildQuota([denied],null,now-60,0);
  assert.match(q.view.summary || q.hint,/目前不能派/);
  const pending=view(c.skipped(id,a,now+1));
  assert.match(pending.view.summary || pending.hint,/等確認/);
});
