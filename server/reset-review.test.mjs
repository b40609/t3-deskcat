import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {buildQuota} from "./quota-smart.mjs";
import * as feeds from "./reset-sources.mjs";
const t=1798257600,H=3600, url="https://x.com/thsottiaux/status/2136595292728484104";
const win=(label,remainingPercent,resetAt)=>({label,remainingPercent,resetAt});
const row=(provider="codex",pct=95,h=75,d=5)=>({provider,id:provider+":"+pct,name:"A",displayName:"A",updatedAt:t,status:"ok",
 primaryWindows:[win("5h",h,t+H),win("Wk",pct,t+d*H)]});
const item={posted:t-60,latest_by:t+12*H,source_url:url,source_level:"backup",text:"Holiday refill changed"};
const run=(a,prev,notice,status="ok",count=0)=>buildQuota([a],prev,t,count,{codex:{status,item:notice}});
test("Claude budgets and per-model deadlines",()=>{
 const q=run({...row("claude"),extraWindows:[win("Wk Sonnet",90,t+H),win("Wk Opus",88,t+H)]});
 assert.match(q.alerts[0][1],/重活/);assert.equal(q.alerts.length,3);
 assert.equal(run(row("claude",14)).doc.recommendations.heavy.length,0);
});
test("time tokens in either order including Pacific daylight time",()=>{
 assert.equal(feeds.deadline("Reset lands before 1pm PST today.",Date.parse("2026-12-25T18:00Z")/1000),Date.parse("2026-12-25T21:00Z")/1000);
 assert.equal(feeds.deadline("rescheduled tomorrow by 4pm PT for Plus or Pro",Date.parse("2026-06-30T20:00Z")/1000),Date.parse("2026-07-01T23:00Z")/1000);
});
test("unknown time still announces once with quote and link",()=>{
 const go=p=>run(row("codex",95,70,90),p,{...item,latest_by:null});
 const q=go();assert.match(q.alerts.flat().join(" "),/時間待確認.*Holiday refill changed.*https:/);
 assert.equal(go(q.doc).alerts.length,0);
});
test("wake with stale quota preserves weekly reminder but no dispatch",()=>{
 const q=run({...row(),updatedAt:t-3600});assert.match(q.alerts.flat().join(" "),/上次讀到/);
 assert.equal(q.doc.recommendations.heavy.length,0);
});
test("outage does not suppress cached announcement",()=>{
 const q=run(row("codex",95,75,90),null,item,"讀不到");assert.match(q.alerts.flat().join(" "),/上次讀到/);
});
test("same cycle survives seconds drift",()=>{
 const a=row(), q=run(a); a.primaryWindows[1].resetAt++;a.updatedAt++;assert.equal(buildQuota([a],q.doc,t+1,0,{codex:{status:"ok"}}).alerts.length,0);
});
test("weekly budget outranks short capacity",()=>{
 const q=buildQuota([row("antigravity",12,95,80),row("antigravity",90,80,80)],null,t,0);
 assert.equal(q.doc.recommendations.heavy[0].accountId,q.doc.accounts[1].accountId);
});
test("soft cap and unknown scope",()=>{
 const q=run(row("codex",90,80,80),null,item,"ok",3);
 assert.match(q.alerts.flat().join(" "),/可以加派 1 件/);assert.equal(q.doc.accounts[0].weeklyReserve,5);
});
test("headline skips zero and gives action",()=>{
 const q=buildQuota([row("claude",0,0),row("codex",92,74,80)],null,t,3,{codex:{item,status:"ok"}});
 assert.match(q.view.summary,/92%.*加派/s);assert.equal(q.view.summary.split("\n").length,2);
});
test("HUD bounded with details in tooltip",()=>{
 const s=readFileSync(new URL("../scripts/deskcat-hud.ps1",import.meta.url),"utf8");
 assert.match(s,/\$hint\.MaxHeight/);assert.match(s,/\$data\.quotaDetails/);
});
test("Gemini public preview only, with official URL",()=>{
 const entry={url:"https://x.com/antigravity/status/2136233307503525904",quoteText:"New reset soon"};
 assert.equal(feeds.fromGemini({upcomingReset:entry}).source_url,entry.url);
 assert.equal(feeds.fromGemini({latest:entry,upcomingReset:null}),null);
 assert.throws(()=>feeds.fromGemini({upcomingReset:{...entry,url:"https://example.org"}}));
});
