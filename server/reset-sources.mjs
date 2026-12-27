import { readFileSync } from "node:fs";
import { writeFileAtomicSync } from "./atomic-write.mjs";

export const backupUrl = "https://gpt-resets.com/api/v1/status";
const geminiUrl = "https://antigravity-resets.com/api/v1/status";
const authors = {codex:["thsottiaux"],antigravity:["_mohansolo","antigravity"]};
const epoch = s => Date.parse(s)/1000;
function original(url,p) {
  const m = typeof url==="string" && /^https:\/\/x\.com\/(\w+)\/status\/(\d{15,22})$/.exec(url);
  return m && authors[p].includes(m[1]) ? BigInt(m[2]).toString() : null;
}

const pacific = new Intl.DateTimeFormat("en-US",{timeZone:"America/Los_Angeles",hour:"numeric",hourCycle:"h23"});
function offset(t) {
  return (new Date(t*1000).getUTCHours()-Number(pacific.format(t*1000))+24)%24;
}
export function deadline(text, posted) {
  const days = text.toLowerCase().match(/\b(today|tomorrow)\b/g);
  const times = [...text.matchAll(/\b(\d{1,2})(?::([0-5]\d))?\s*(am|pm)\s*(PST|PDT|PT)\b/gi)];
  if (days?.length!==1 || times.length!==1 || !Number.isFinite(posted) ||
      /\b(maybe|might|possibly|rumor)\b|\?/i.test(text)) return null;
  const [,h,m,half,z]=times[0];
  if (+h<1 || +h>12) return null;
  const zone=z.toUpperCase(), fixed={PST:8,PDT:7}[zone];
  const date=Math.floor((posted-(fixed??offset(posted))*3600)/86400)+Number(days[0]==="tomorrow");
  const local=date*86400+(h%12+(/pm/i.test(half)?12:0))*3600+Number(m||0)*60;
  const candidates=(fixed?[fixed]:[7,8]).map(x=>local+x*3600).filter(t=>fixed || t-offset(t)*3600===local);
  return candidates.length===1 && candidates[0]>posted ? candidates[0] : null;
}

// A missing schedule is not a retraction. A terminal observation is scoped
// to a post, even if it came from the history part of the response.
export const CLEAR = Symbol("unidentified terminal reset");
const lifetime = 48*3600;
const closed = state => ["withdrawn","completed","expired"].includes(state);

function post(provider,url) {
  const id=original(url,provider);
  if (!id) throw Error("invalid announcement URL");
  return {id,source_url:url,posted:Number((BigInt(id)>>22n)+1288834974657n)/1000};
}

function terminal(provider,s,url,text) {
  const status=String(s.status??"").toLowerCase();
  let state;
  if (["cancelled","canceled","withdrawn"].includes(status) ||
      /\b(cancelled|canceled|withdrawn)\b/i.test(text)) state="withdrawn";
  else if (status==="expired") state="expired";
  else if (["completed","confirmed"].includes(status) || s.reset_type==="banked" ||
           /\b(banked|redeem)\b/i.test(text)) state="completed";
  if (state) return url ? {...post(provider,url),state} : CLEAR;
}

// Date.parse normalizes impossible calendar dates and accepts local times.
// Only an explicit instant can corroborate the separately parsed post text.
function suppliedTime(s) {
  if (typeof s!=="string" || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(s)) return null;
  const date=s.slice(0,10), day=new Date(date+"T00:00:00Z");
  return Number.isFinite(day.valueOf()) && day.toISOString().startsWith(date) ? epoch(s) : null;
}

function announcement(provider,s,url,text,history=false) {
  const end=terminal(provider,s,url,text);
  if (end) return end;
  if (typeof text!=="string") throw Error("invalid announcement");
  const origin=post(provider,url);
  const parsed=deadline(text,origin.posted);
  if (history && (!parsed || !/\btomorrow\b/i.test(text))) return null;
  const supplied=suppliedTime(s.scheduled_for);
  const verified=!history && parsed!==null && parsed===supplied;
  const latest_by=history || verified || s.scheduled_for==null ? parsed : null;
  // Require a standalone schedule, not the absence of known follow-up words.
  const singleEvent=verified && /^(?:\w+ )?reset (?:landing|lands|arrives) (?:today|tomorrow) by \d{1,2}(?::\d\d)?\s*(?:am|pm)\s*(?:PST|PDT|PT)\.?$/i.test(text.trim());
  return {...origin,source_level:"backup",latest_by,singleEvent,text:text.slice(0,500),
    state:verified?"confirmed":"pending",pending:!verified,confidence:verified?"最晚時間":"待確認"};
}

export function fromBackup(data) {
  const s=data?.scheduled_reset;
  const last=data?.latest_reset;
  const url=last?.source?.url??last?.tweet_url;
  if (s===null) {
    if (!url) return null;
    return announcement("codex",last,url,last.text,true);
  }
  if (!s) throw Error("missing scheduled_reset");
  if (url && original(url,"codex")===original(s.tweet_url,"codex")) {
    const end=terminal("codex",last,url,last.text);
    if (end?.state==="withdrawn") return end;
  }
  return announcement("codex",s,s.tweet_url,s.text);
}
export function fromGemini(data) {
  const s=data?.upcomingReset;
  if (s===null) return null;
  if (!s) throw Error("missing upcomingReset");
  return announcement("antigravity",s,s.url??s.sourceUrl,s.quoteText??s.rawText);
}
async function json(url) {
  const res=await fetch(url,{signal:AbortSignal.timeout(10000),redirect:"error",credentials:"omit"});
  if (!res.ok) throw Error("HTTP "+res.status);
  return res.json();
}
export async function backup(){ return fromBackup((await json(backupUrl)).data); }

function active(item,provider,now) {
  return item && original(item.source_url,provider) && !closed(item.state) &&
    item.posted<=now+lifetime && now<Math.min(item.posted+lifetime,
      (item.firstSeen??item.posted)+lifetime, item.latest_by??Infinity);
}

function pending(item) {
  return {...item,state:"pending",pending:true,confidence:"待確認"};
}

function refreshed(provider,previous,result,now) {
  // Keep compact per-post records until even a replay is too old to display.
  const records=structuredClone(previous?.records??{});
  for (const [id,r] of Object.entries(records)) {
    if (r.posted+lifetime<=now) delete records[id];
    else if (!closed(r.state) && (r.firstSeen+lifetime<=now || (r.deadline??Infinity)<=now)) r.state="expired";
  }
  const poll={next:now+1200,records,item:null,checked:null};
  // Preserve the older cache's provider-wide withdrawal until it ages out.
  if (previous?.closedAt>now-lifetime) poll.closedAt=previous.closedAt;
  const old=previous?.item;
  const prior=active(old,provider,now) ? old : null;
  const retain=()=>{
    if (!prior) return poll;
    if (records[prior.id]) records[prior.id].state="pending";
    return {...poll,item:pending(prior),checked:previous.checked};
  };
  if (!result) return retain();
  if (result===CLEAR) {
    if (!old) return poll;
    result={...old,id:original(old.source_url,provider),state:"withdrawn"};
  }
  const {id,posted,state,latest_by}=result;
  if (!id || posted>now+lifetime || posted+lifetime<=now) return retain();
  const record=records[id]??={posted,firstSeen:now,retired:[]};
  const same=prior && original(prior.source_url,provider)===id;
  if (closed(state)) {
    record.state=state;
    return same ? poll : retain();
  }
  if (closed(record.state) || posted<=(poll.closedAt??0) || (prior && posted<prior.posted))
    return retain();
  if (record.retired.includes(latest_by)) return retain();
  const confirmed=state==="confirmed" && posted<=record.firstSeen && latest_by>now;
  if (!confirmed && same) return retain();
  if (confirmed && record.deadline && latest_by!==record.deadline)
    record.retired.push(record.deadline);
  const item={...result,firstSeen:record.firstSeen};
  if (!active(item,provider,now)) {
    record.state="expired";
    return retain();
  }
  if (prior && !same && records[prior.id]) records[prior.id].state="expired";
  record.deadline=latest_by;
  record.state=confirmed?"confirmed":"pending";
  return {...poll,item:confirmed?item:pending(item),checked:confirmed?now:null};
}

export class ResetSources {
  constructor(path,read={codex:backup,antigravity:async()=>fromGemini(await json(geminiUrl))}) {
    this.path=path;
    this.read=read;
    this.cache={};
    try { if(path) this.cache=JSON.parse(readFileSync(path,"utf8")).feeds??{}; } catch {}
  }
  async refresh(providers,now) {
    if(this.busy) return;
    const due=Object.keys(authors).filter(p=>providers.has(p) && !(this.cache[p]?.next>now));
    if(!due.length) return;
    this.busy=true;
    try {
      await Promise.all(due.map(async p=>{
        try { this.cache[p]=refreshed(p,this.cache[p],await this.read[p](),now); }
        catch {
          const failures=Math.min(5,(this.cache[p]?.failures||0)+1);
          this.cache[p]={...this.cache[p],next:now+Math.min(21600,1200*2**failures),failures};
        }
      }));
      if(this.path) writeFileAtomicSync(this.path,JSON.stringify({feeds:this.cache}));
    } finally {this.busy=false;}
  }
  view(now) {
    const out={};
    for(const p of Object.keys(authors)){
      const s=this.cache[p],item=s?.item;
      // Old cache entries predate validation of the supplied date.
      const current=active(item,p,now) ? item.state==="confirmed" && item.posted<=now ? item : pending(item) : null;
      out[p]={status:!s?"查詢中":s.failures||s.next<now?"讀不到":current?.pending?"待確認":"ok",
        checked:s?.checked,item:current};
    }
    return out;
  }
}
